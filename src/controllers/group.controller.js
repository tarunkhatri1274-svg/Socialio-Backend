import mongoose from "mongoose";
import Group from "../models/messages/group.model.js";
import Message from "../models/messages/message.model.js";
import User from "../models/user/user.model.js";
import { getIO, onlineUsers } from "../config/sockets.js";
import { createNotification } from "./notification.helper.js";
import { sendPushToUser } from "../utils/pushNotification.js";
import { deleteFileByUrl } from "../config/gridfs.js";
import { getBlockedIdSets } from "../utils/blockHelper.js";

const GROUP_PREFIX = "group_";

// Kept in sync with THREE_DAYS_MS in message.controllers.js / jobs/expire.media.js
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

// ─────────────────────────────────────────────────────────────────────────
// Helper: broadcast to every ACCEPTED member currently online, optionally
// skipping one user id (usually the actor who triggered the event).
// ─────────────────────────────────────────────────────────────────────────
const emitToGroupMembers = (group, event, payload, { skip } = {}) => {
  const io = getIO();
  group.members.forEach((m) => {
    if (m.status !== "accepted") return;
    if (skip && m.user.toString() === skip.toString()) return;
    const sid = onlineUsers.get(m.user.toString());
    if (sid) io.to(sid).emit(event, payload);
  });
};

const pushGroupCounts = async (userId) => {
  const io = getIO();
  const sid = onlineUsers.get(userId.toString());
  if (!sid) return;
  const requestCount = await Group.countDocuments({
    members: { $elemMatch: { user: userId, status: "pending" } },
  });
  io.to(sid).emit("groupInboxCounts", { groupRequestCount: requestCount });
};

// ── Stored-file cleanup (GridFS) ────────────────────────────────────────
async function destroyMediaAsset(media) {
  try {
    if (!media?.url) return;
    await deleteFileByUrl(media.url);
  } catch (err) {
    console.error("File delete failed:", err.message);
  }
}

// ── Create a group + invite the initial member list ────────────────────
export const createGroup = async (req, res) => {
  try {
    const creatorId = req.user._id;
    const { name, memberIds = [] } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: "Group name is required" });
    }

    // 🚫 Strict block: can't add anyone who is blocked either way
    const { hidden: blockedWithCreator } = await getBlockedIdSets(creatorId);
    const uniqueMemberIds = [...new Set((memberIds || []).map(String))].filter(
      (id) => id !== creatorId.toString() && !blockedWithCreator.includes(id)
    );

    if (uniqueMemberIds.length === 0) {
      return res.status(400).json({ success: false, message: "Add at least one member" });
    }

    const groupId = new mongoose.Types.ObjectId();
    const chatId = `${GROUP_PREFIX}${groupId.toString()}`;

    const members = [
      { user: creatorId, status: "accepted", role: "admin", joinedAt: new Date(), invitedBy: creatorId },
      ...uniqueMemberIds.map((id) => ({
        user: id,
        status: "pending",
        role: "member",
        invitedBy: creatorId,
      })),
    ];

    const group = await Group.create({
      _id: groupId,
      chatId,
      name: name.trim(),
      creator: creatorId,
      members,
      lastMessageText: "",
    });

    const creator = await User.findById(creatorId).select("username");

    const sysMsg = await Message.create({
      chatId,
      group: group._id,
      isSystem: true,
      text: `${creator?.username || "Someone"} created the group "${group.name}"`,
    });
    group.lastMessageAt = sysMsg.createdAt;
    group.lastMessageText = sysMsg.text;
    await group.save();

    const io = getIO();
    for (const id of uniqueMemberIds) {
      const sid = onlineUsers.get(id.toString());
      if (sid) {
        io.to(sid).emit("groupInviteReceived", {
          chatId,
          groupId: group._id,
          name: group.name,
          invitedBy: { _id: creatorId, username: creator?.username },
        });
      }
      await pushGroupCounts(id);
      await createNotification({
        recipientId: id,
        senderId: creatorId,
        type: "group_invite",
        message: `${creator?.username || "Someone"} added you to the group "${group.name}"`,
        chatId,
        link: `/messages/${chatId}`,
      });
    }

    const populated = await Group.findById(group._id).populate(
      "members.user",
      "username profilePic isPrivate"
    );

    res.status(201).json({ success: true, group: populated });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ── Invite / add more members to an existing group ─────────────────────
// ANY accepted member can add people — not just admins.
export const inviteToGroup = async (req, res) => {
  try {
    const userId = req.user._id;
    const { chatId } = req.params;
    const { memberIds: rawMemberIds = [] } = req.body;
    // 🚫 Strict block: can't invite anyone who is blocked either way
    const { hidden: blockedWithMe } = await getBlockedIdSets(userId);
    const memberIds = (rawMemberIds || []).map(String).filter((id) => !blockedWithMe.includes(id));

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You are not a member of this group" });
    }

    // A previously-declined/left member re-added should go back to pending,
    // not be silently skipped as "already a member".
    const activeIds = new Set(
      group.members.filter((m) => m.status !== "declined").map((m) => m.user.toString())
    );
    const toAdd = [...new Set((memberIds || []).map(String))].filter((id) => !activeIds.has(id));
    const toReinvite = group.members.filter(
      (m) => m.status === "declined" && (memberIds || []).map(String).includes(m.user.toString())
    );

    if (toAdd.length === 0 && toReinvite.length === 0) {
      return res.status(400).json({ success: false, message: "No new members to add" });
    }

    toAdd.forEach((id) => {
      group.members.push({ user: id, status: "pending", role: "member", invitedBy: userId });
    });
    toReinvite.forEach((m) => {
      m.status = "pending";
      m.invitedBy = userId;
      m.leftAt = null;
    });
    await group.save();

    const allNewIds = [...toAdd, ...toReinvite.map((m) => m.user.toString())];
    const actor = await User.findById(userId).select("username");
    const io = getIO();
    for (const id of allNewIds) {
      const sid = onlineUsers.get(id.toString());
      if (sid) {
        io.to(sid).emit("groupInviteReceived", {
          chatId,
          groupId: group._id,
          name: group.name,
          invitedBy: { _id: userId, username: actor?.username },
        });
      }
      await pushGroupCounts(id);
      await createNotification({
        recipientId: id,
        senderId: userId,
        type: "group_invite",
        message: `${actor?.username || "Someone"} added you to the group "${group.name}"`,
        chatId,
        link: `/messages/${chatId}`,
      });
    }

    res.status(200).json({ success: true, addedCount: allNewIds.length });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ── Pending group invites for the current user ─────────────────────────
export const getGroupRequests = async (req, res) => {
  try {
    const userId = req.user._id;
    const groups = await Group.find({
      members: { $elemMatch: { user: userId, status: "pending" } },
    })
      .populate("members.user", "username profilePic")
      .populate("creator", "username profilePic")
      .sort({ lastMessageAt: -1 })
      .lean();

    // 🚫 Strict block: hide invites sent by people blocked either way
    const { hidden } = await getBlockedIdSets(userId);
    const requests = groups
      .filter((g) => {
        const mine = g.members.find((m) => m.user._id.toString() === userId.toString());
        return !hidden.includes(String(mine?.invitedBy?._id ?? mine?.invitedBy));
      })
      .map((g) => {
      const me = g.members.find((m) => m.user._id.toString() === userId.toString());
      return {
        chatId: g.chatId,
        groupId: g._id,
        name: g.name,
        avatar: g.avatar,
        creator: g.creator,
        invitedBy: me?.invitedBy,
        memberCount: g.members.filter((m) => m.status === "accepted").length,
      };
    });

    res.status(200).json({ success: true, requests });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── Accept a group invite ───────────────────────────────────────────────
export const acceptGroupInvite = async (req, res) => {
  try {
    const userId = req.user._id;
    const { chatId } = req.params;

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });

    const member = group.members.find(
      (m) => m.user.toString() === userId.toString() && m.status === "pending"
    );
    if (!member) return res.status(404).json({ success: false, message: "Invite not found" });

    member.status = "accepted";
    member.joinedAt = new Date();
    await group.save();

    const me = await User.findById(userId).select("username");
    const sysMsg = await Message.create({
      chatId,
      group: group._id,
      isSystem: true,
      text: `${me?.username || "Someone"} joined the group`,
    });
    group.lastMessageAt = sysMsg.createdAt;
    group.lastMessageText = sysMsg.text;
    await group.save();

    emitToGroupMembers(group, "groupMemberJoined", {
      chatId,
      user: { _id: userId, username: me?.username },
      message: sysMsg,
    });
    await pushGroupCounts(userId);

    const populated = await Group.findById(group._id).populate(
      "members.user",
      "username profilePic isPrivate"
    );
    res.status(200).json({ success: true, group: populated });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── Decline a group invite ──────────────────────────────────────────────
export const declineGroupInvite = async (req, res) => {
  try {
    const userId = req.user._id;
    const { chatId } = req.params;

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });

    const member = group.members.find(
      (m) => m.user.toString() === userId.toString() && m.status === "pending"
    );
    if (!member) return res.status(404).json({ success: false, message: "Invite not found" });

    member.status = "declined";
    await group.save();
    await pushGroupCounts(userId);

    res.status(200).json({ success: true, message: "Invite declined" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── Exit a group (any accepted member, including admins) ───────────────
export const exitGroup = async (req, res) => {
  try {
    const userId = req.user._id;
    const { chatId } = req.params;

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });

    const member = group.members.find(
      (m) => m.user.toString() === userId.toString() && m.status === "accepted"
    );
    if (!member) return res.status(404).json({ success: false, message: "You're not in this group" });

      member.status = "declined";
    member.leftAt = new Date();

    // delete this user's wallpaper file; they no longer belong to the group
    const myWp = group.wallpapers?.get(userId.toString());
    if (myWp?.type === "image" && myWp.value) await destroyMediaAsset({ url: myWp.value });
    group.wallpapers?.delete(userId.toString());

    const me = await User.findById(userId).select("username");
    const remainingAdmins = group.members.some(
      (m) => m.status === "accepted" && m.role === "admin" && m.user.toString() !== userId.toString()
    );
    const remainingAccepted = group.members.filter(
      (m) => m.status === "accepted" && m.user.toString() !== userId.toString()
    );

    if (member.role === "admin" && !remainingAdmins && remainingAccepted.length > 0) {
      const next = remainingAccepted.sort(
        (a, b) => new Date(a.joinedAt || 0) - new Date(b.joinedAt || 0)
      )[0];
      const nextMember = group.members.find((m) => m.user.toString() === next.user.toString());
      if (nextMember) nextMember.role = "admin";
    }

    await group.save();

    const sysMsg = await Message.create({
      chatId,
      group: group._id,
      isSystem: true,
      text: `${me?.username || "Someone"} left the group`,
    });
    group.lastMessageAt = sysMsg.createdAt;
    group.lastMessageText = sysMsg.text;
    await group.save();

    emitToGroupMembers(group, "groupMemberLeft", {
      chatId,
      user: { _id: userId, username: me?.username },
      message: sysMsg,
    }, { skip: userId });

    const stillHasMembers = group.members.some((m) => m.status === "accepted");
    if (!stillHasMembers) {
      if (group.avatar) await destroyMediaAsset({ url: group.avatar });
      for (const wp of group.wallpapers?.values() || []) {
        if (wp?.type === "image" && wp.value) await destroyMediaAsset({ url: wp.value });
      }
      const remainingMessages = await Message.find({ chatId });
      const withMedia = remainingMessages.filter((m) => m.media?.url);
      await Promise.all(withMedia.map((m) => destroyMediaAsset(m.media)));
      await Message.deleteMany({ chatId });
      await Group.deleteOne({ _id: group._id });
    }

    res.status(200).json({ success: true, message: "Left the group" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── Remove a member ──────────────────────────────────────────────────────
// CHANGED: any accepted member can remove any other accepted member —
// this is no longer admin-only. (A member still can't remove themselves
// this way; they should use "Exit Group" instead.)
export const removeGroupMember = async (req, res) => {
  try {
    const userId = req.user._id;
    const { chatId } = req.params;
    const { memberId } = req.body;

    if (!memberId) return res.status(400).json({ success: false, message: "memberId is required" });
    if (memberId.toString() === userId.toString()) {
      return res.status(400).json({ success: false, message: "Use Exit Group to remove yourself" });
    }

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }
    if (!group.isAdmin(userId)) {
    return res.status(403).json({ success: false, message: "Only admins can remove members" });
    }
    const member = group.members.find(
      (m) => m.user.toString() === memberId && m.status === "accepted"
    );
    if (!member) return res.status(404).json({ success: false, message: "Member not found" });

    member.status = "declined";
    member.leftAt = new Date();

    const removedWp = group.wallpapers?.get(memberId.toString());
    if (removedWp?.type === "image" && removedWp.value) {
      await destroyMediaAsset({ url: removedWp.value });
    }
    group.wallpapers?.delete(memberId.toString());
    await group.save();

    const actor = await User.findById(userId).select("username");
    const removedUser = await User.findById(memberId).select("username");
    const sysMsg = await Message.create({
      chatId,
      group: group._id,
      isSystem: true,
      text: `${removedUser?.username || "A member"} was removed from the group by ${actor?.username || "a member"}`,
    });
    group.lastMessageAt = sysMsg.createdAt;
    group.lastMessageText = sysMsg.text;
    await group.save();

    emitToGroupMembers(group, "groupMemberLeft", {
      chatId,
      user: { _id: memberId, username: removedUser?.username },
      message: sysMsg,
      removed: true,
    });

    const sid = onlineUsers.get(memberId.toString());
    if (sid) getIO().to(sid).emit("removedFromGroup", { chatId, groupName: group.name });

    res.status(200).json({ success: true, message: "Member removed" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── Rename a group (admin only — unchanged) ─────────────────────────────
export const renameGroup = async (req, res) => {
  try {
    const userId = req.user._id;
    const { chatId } = req.params;
    const { name } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: "Name can't be empty" });
    }

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAdmin(userId)) {
      return res.status(403).json({ success: false, message: "Only admins can rename the group" });
    }

    const oldName = group.name;
    group.name = name.trim();

    const me = await User.findById(userId).select("username");
    const sysMsg = await Message.create({
      chatId,
      group: group._id,
      isSystem: true,
      text: `${me?.username || "Someone"} renamed the group from "${oldName}" to "${group.name}"`,
    });
    group.lastMessageAt = sysMsg.createdAt;
    group.lastMessageText = sysMsg.text;
    await group.save();

    emitToGroupMembers(group, "groupRenamed", { chatId, name: group.name, message: sysMsg });

    res.status(200).json({ success: true, name: group.name });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── My groups ─────────────────────────────────────────────────────────
export const getMyGroups = async (req, res) => {
  try {
    const userId = req.user._id;
    const groups = await Group.find({
      members: { $elemMatch: { user: userId, status: "accepted" } },
      clearedFor: { $ne: userId },
    })
      .populate("members.user", "username profilePic")
      .sort({ lastMessageAt: -1 })
      .lean();

    const result = groups.map((g) => ({
      chatId: g.chatId,
      groupId: g._id,
      name: g.name,
      avatar: g.avatar,
      isGroup: true,
      members: g.members.filter((m) => m.status === "accepted"),
      lastMessageAt: g.lastMessageAt,
      lastMessageText: g.lastMessageText,
      unreadCounts: g.unreadCounts || {},
    }));

    res.status(200).json({ success: true, groups: result });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── Group details ────────────────────────────────────────────────────
export const getGroupDetails = async (req, res) => {
  try {
    const { chatId } = req.params;
    const group = await Group.findOne({ chatId }).populate(
      "members.user",
      "username profilePic isPrivate"
    );
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    const me = req.user._id.toString();
    const allowed = group.members.some(
     (m) => m.user?._id?.toString() === me && m.status !== "declined"
     );
     if (!allowed) return res.status(403).json({ success: false, message: "Not allowed" });
    res.status(200).json({ success: true, group });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── Send a message into a group ─────────────────────────────────────────
export const sendGroupMessage = async (req, res) => {
  try {
    const senderId = req.user._id;
    const { chatId, text, media, replyTo, sharedPost } = req.body;

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(senderId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }
    if (replyTo && !(await Message.exists({ _id: replyTo, chatId }))) {
   return res.status(400).json({ success: false, message: "Invalid reply" });
    }
    const newMessage = await Message.create({
      chatId,
      group: group._id,
      user: senderId,
      text,
      media,
      sharedPost,
      replyTo: replyTo || null,
      mediaExpiresAt: media?.url ? new Date(Date.now() + THREE_DAYS_MS) : null,
    });

    await newMessage.populate("user", "username profilePic");
    await newMessage.populate({
      path: "replyTo",
      populate: { path: "user", select: "username profilePic" },
    });

    group.lastMessageAt = new Date();
    group.lastMessageText = text?.slice(0, 80) || (media?.url ? "📎 Media" : sharedPost ? "📷 Shared a post" : "");
    group.members.forEach((m) => {
      if (m.status !== "accepted") return;
      if (m.user.toString() === senderId.toString()) return;
      const current = group.unreadCounts.get(m.user.toString()) || 0;
      group.unreadCounts.set(m.user.toString(), current + 1);
    });
    group.clearedFor = [];
    await group.save();

const acceptedIds = group.members
  .filter((m) => m.status === "accepted")
  .map((m) => m.user);
const mutedSet = await getMutedSet(acceptedIds, senderId);

emitGroupMessage(
  group,
  { chatId, groupId: group._id, message: newMessage },
  senderId,
  mutedSet
);

// Offline push fallback (skips muted members)
const senderName = newMessage.user?.username || "Someone";
const previewText =
  text?.slice(0, 100) || (media?.url ? "📎 Media" : sharedPost ? "📷 Shared a post" : "Sent a message");
group.members.forEach((m) => {
  if (m.status !== "accepted") return;
  if (m.user.toString() === senderId.toString()) return;
  if (mutedSet.has(m.user.toString())) return; // ← muted: no push
  const sid = onlineUsers.get(m.user.toString());
  if (!sid) {
    sendPushToUser(m.user, {
      title: group.name || "Group message",
      body: `${senderName}: ${previewText}`,
      data: { type: "group_message", chatId, groupId: group._id.toString() },
    });
  }
});

    res.status(201).json(newMessage);
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ── Get group messages (oldest first) ───────────────────────────────────
export const getGroupMessages = async (req, res) => {
  try {
    const { chatId } = req.params;
    const userId = req.user._id;

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }

    const messages = await Message.find({
      chatId,
      deletedFor: { $nin: [userId] },
      deletedForEveryone: { $ne: true },
    })
      .sort({ createdAt: 1 })
      .populate("user", "username profilePic")
      .populate({
        path: "replyTo",
        populate: { path: "user", select: "username profilePic" },
      });

    group.unreadCounts.set(userId.toString(), 0);
    await group.save();

    res.status(200).json(messages);
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ── NEW — Edit a group message (text only, sender only) ────────────────
export const editGroupMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    const { text, chatId } = req.body;
    const userId = req.user._id;

    const message = await Message.findById(messageId);
    if (!message) return res.status(404).json({ success: false, message: "Message not found" });

    const group = await Group.findOne({ chatId: message.chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }
    if (message.user?.toString() !== userId.toString()) {
      return res.status(403).json({ success: false, message: "You are not the owner of this message" });
    }
    if (message.media?.url || message.sharedPost?.postId || message.sharedPost?.storyId) {
      return res.status(400).json({ success: false, message: "Media and shared-post messages can't be edited" });
    }

    message.text = text;
    message.isEdited = true;
    const updatedMessage = await message.save();
    await updatedMessage.populate("user", "username profilePic");

    emitToGroupMembers(group, "groupMessageEdited", {
      messageId,
      text,
      chatId: group.chatId,
      editedAt: new Date(),
    }, { skip: userId });

    res.status(200).json(updatedMessage);
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ── NEW — Like / unlike a group message ─────────────────────────────────
export const toggleLikeGroupMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    const { chatId } = req.body;
    const userId = req.user._id;

    const message = await Message.findById(messageId);
    if (!message) return res.status(404).json({ success: false, message: "Message not found" });

    const group = await Group.findOne({ chatId: message.chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }

    const alreadyLiked = message.likes?.some((id) => id.toString() === userId.toString());
    if (alreadyLiked) {
      message.likes = message.likes.filter((id) => id.toString() !== userId.toString());
    } else {
      message.likes = [...(message.likes || []), userId];
    }
    const updatedMessage = await message.save();

    emitToGroupMembers(group, "groupMessageLiked", {
      messageId,
      chatId: group.chatId,
      likes: updatedMessage.likes,
      likedBy: userId,
      liked: !alreadyLiked,
    });

    res.status(200).json(updatedMessage);
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ── NEW — Forward any message (1:1 or group origin) INTO a group ───────
export const forwardMessageToGroup = async (req, res) => {
  try {
    const userId = req.user._id;
    const { chatId } = req.params; // destination group chatId
    const { messageId } = req.body;

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }

    const original = await Message.findById(messageId);
    if (!original) return res.status(404).json({ success: false, message: "Original message not found" });
    const dm = /^([a-f0-9]{24})_([a-f0-9]{24})$/i.exec(original.chatId);
   const canRead = dm
    ? dm[1] === userId.toString() || dm[2] === userId.toString()
   : (await Group.findOne({ chatId: original.chatId }))?.isAcceptedMember(userId);
   if (!canRead) return res.status(403).json({ success: false, message: "Not allowed" });
    const forwardedMessage = await Message.create({
      chatId,
      group: group._id,
      user: userId,
      text: original.text,
      media: original.media,
      sharedPost: original.sharedPost,
      isForwarded: true,
      originalMessageId: original._id,
      mediaExpiresAt: original.media?.url ? new Date(Date.now() + THREE_DAYS_MS) : null,
    });

    await forwardedMessage.populate("user", "username profilePic");

    group.lastMessageAt = new Date();
    group.lastMessageText = original.text?.slice(0, 80) || "📎 Media";
    group.members.forEach((m) => {
      if (m.status !== "accepted" || m.user.toString() === userId.toString()) return;
      const current = group.unreadCounts.get(m.user.toString()) || 0;
      group.unreadCounts.set(m.user.toString(), current + 1);
    });
    group.clearedFor = [];
    await group.save();

const acceptedIds = group.members
  .filter((m) => m.status === "accepted")
  .map((m) => m.user);
const mutedSet = await getMutedSet(acceptedIds, userId);
emitGroupMessage(
  group,
  { chatId, groupId: group._id, message: forwardedMessage },
  userId,
  mutedSet
);

    res.status(201).json(forwardedMessage);
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ── Delete a group message (for me OR for everyone) ─────────────────────
export const deleteGroupMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    const { chatId, forEveryone } = req.body;
    const userId = req.user._id;

    const message = await Message.findById(messageId);
    if (!message) return res.status(404).json({ success: false, message: "Message not found" });

    const group = await Group.findOne({ chatId: message.chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }

    const isOwner = message.user?.toString() === userId.toString();

    if (forEveryone) {
      if (!isOwner && !group.isAdmin(userId)) {
        return res.status(403).json({
          success: false,
          message: "Only the sender or a group admin can delete this for everyone",
        });
      }

      if (message.media?.url) {
        await destroyMediaAsset(message.media);
      }

      await Message.deleteOne({ _id: messageId });

      emitToGroupMembers(group, "groupMessageDeletedForEveryone", {
        messageId,
        chatId: group.chatId,
        deletedAt: new Date(),
      });

      return res.status(200).json({ success: true, message: "Message deleted for everyone", messageId });
    }

    if (!message.deletedFor.some((id) => id.toString() === userId.toString())) {
      message.deletedFor.push(userId);
      await message.save();
    }

    const acceptedIds = group.members
      .filter((m) => m.status === "accepted")
      .map((m) => m.user.toString());
    const allDeleted = acceptedIds.every((id) =>
      message.deletedFor.some((d) => d.toString() === id)
    );
    if (allDeleted) {
      if (message.media?.url) await destroyMediaAsset(message.media);
      await Message.deleteOne({ _id: message._id });
    }

    res.status(200).json({ success: true, message: "Message deleted for you", messageId });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};


// ─────────────────────────────────────────────────────────────────────────
// Group chat wallpaper — per-user, per-group. Same pattern as the 1:1
// version in message.controllers.js: stored on the Group doc's
// `wallpapers` map (see group.model.js), keyed by userId, instead of only
// in the app's AsyncStorage. The old MongoDB (GridFS) photo is destroyed
// straight from its URL when it's replaced or cleared.
// ─────────────────────────────────────────────────────────────────────────
export const getGroupWallpaper = async (req, res) => {
  try {
    const { chatId } = req.params;
    const userId = req.user._id.toString();

    const group = await Group.findOne({ chatId }).select("wallpapers");
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });

    const wallpaper = group.wallpapers?.get(userId) || null;
    res.status(200).json({ success: true, wallpaper });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const setGroupWallpaper = async (req, res) => {
  try {
    const { chatId } = req.params;
    const userId = req.user._id.toString();

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }

    const previous = group.wallpapers?.get(userId) || null;

    let wallpaper;
    if (req.file) {
      wallpaper = { presetId: null, type: "image", value: req.file.path.replace(/^http:\/\//i, "https://") };
    } else {
      const { id, type, value, sticker, stickerOpacity, stickerSize, stickerGap, icons, iconColor, iconOpacity, iconSize, gap } = req.body;
      wallpaper = { presetId: id ?? null, type, value, sticker, stickerOpacity, stickerSize, stickerGap, icons, iconColor, iconOpacity, iconSize, gap };
    }

    group.wallpapers.set(userId, wallpaper);
    await group.save();

    if (previous?.type === "image" && previous.value && previous.value !== wallpaper.value) {
      await destroyMediaAsset({ url: previous.value, mediaType: "image" });
    }

    res.status(200).json({ success: true, wallpaper });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const clearGroupWallpaper = async (req, res) => {
  try {
    const { chatId } = req.params;
    const userId = req.user._id.toString();

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });

    const previous = group.wallpapers?.get(userId) || null;
    group.wallpapers.delete(userId);
    await group.save();

    if (previous?.type === "image" && previous.value) {
      await destroyMediaAsset({ url: previous.value, mediaType: "image" });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Polls — WhatsApp-style. A poll is a normal Message with a `poll` sub-doc
// (see message.model.js). Votes are stored as user ids on each option; the
// client resolves names/avatars from the group's member list, so the
// "voter list" costs no extra queries.
// ─────────────────────────────────────────────────────────────────────────
const MAX_POLL_OPTIONS = 12;

const pollPayload = (message) => ({
  messageId: message._id,
  chatId: message.chatId,
  options: message.poll.options.map((o) => ({ _id: o._id, text: o.text, votes: o.votes })),
});

// ── Create a poll in a group ───────────────────────────────────────────
export const createGroupPoll = async (req, res) => {
  try {
    const senderId = req.user._id;
    const { chatId, question, options = [], allowMultiple = true } = req.body;

    const q = (question || "").trim();
    if (!q) return res.status(400).json({ success: false, message: "Poll question is required" });
    if (q.length > 250) return res.status(400).json({ success: false, message: "Question is too long (max 250)" });

    const cleaned = [...new Set((options || []).map((o) => String(o || "").trim()).filter(Boolean))];
    if (cleaned.length < 2) {
      return res.status(400).json({ success: false, message: "A poll needs at least 2 different options" });
    }
    if (cleaned.length > MAX_POLL_OPTIONS) {
      return res.status(400).json({ success: false, message: `A poll can have at most ${MAX_POLL_OPTIONS} options` });
    }

    const group = await Group.findOne({ chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(senderId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }

    const newMessage = await Message.create({
      chatId,
      group: group._id,
      user: senderId,
      text: q, // kept so reply-quotes / previews have something to show
      poll: {
        question: q,
        allowMultiple: allowMultiple !== false,
        options: cleaned.map((text) => ({ text: text.slice(0, 100), votes: [] })),
      },
    });
    await newMessage.populate("user", "username profilePic");

    group.lastMessageAt = new Date();
    group.lastMessageText = `📊 ${q}`.slice(0, 80);
    group.members.forEach((m) => {
      if (m.status !== "accepted") return;
      if (m.user.toString() === senderId.toString()) return;
      const current = group.unreadCounts.get(m.user.toString()) || 0;
      group.unreadCounts.set(m.user.toString(), current + 1);
    });
    group.clearedFor = [];
    await group.save();

    const acceptedIds = group.members
  .filter((m) => m.status === "accepted")
  .map((m) => m.user);
const mutedSet = await getMutedSet(acceptedIds, senderId);

emitGroupMessage(
  group,
  { chatId, groupId: group._id, message: newMessage },
  senderId,
  mutedSet
);

const senderName = newMessage.user?.username || "Someone";
group.members.forEach((m) => {
  if (m.status !== "accepted") return;
  if (m.user.toString() === senderId.toString()) return;
  if (mutedSet.has(m.user.toString())) return;
  if (!onlineUsers.get(m.user.toString())) {
    sendPushToUser(m.user, {
      title: group.name || "Group message",
      body: `${senderName} created a poll: ${q.slice(0, 80)}`,
      data: { type: "group_message", chatId, groupId: group._id.toString() },
    });
  }
});
    res.status(201).json(newMessage);
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ── Vote / change vote / remove vote ───────────────────────────────────
// Body: { optionIds: [...] } = the user's FULL selection after this action.
// An empty array removes the user's vote (WhatsApp "tap again to unvote").
export const voteGroupPoll = async (req, res) => {
  try {
    const userId = req.user._id;
    const { messageId } = req.params;
    const { optionIds = [] } = req.body;

    const message = await Message.findById(messageId);
    if (!message || !message.poll) {
      return res.status(404).json({ success: false, message: "Poll not found" });
    }

    const group = await Group.findOne({ chatId: message.chatId });
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }

    const validIds = new Set(message.poll.options.map((o) => o._id.toString()));
    let chosen = [...new Set((optionIds || []).map(String))].filter((id) => validIds.has(id));
    if (!message.poll.allowMultiple) chosen = chosen.slice(0, 1);

    // Atomic updates (no save()) so two people voting at the same moment
    // can't hit a Mongoose VersionError or overwrite each other's votes.
    await Message.updateOne(
      { _id: messageId },
      { $pull: { "poll.options.$[].votes": userId } }
    );
    if (chosen.length) {
      await Message.updateOne(
        { _id: messageId },
        { $addToSet: { "poll.options.$[o].votes": userId } },
        { arrayFilters: [{ "o._id": { $in: chosen.map((id) => new mongoose.Types.ObjectId(id)) } }] }
      );
    }

    const updated = await Message.findById(messageId).select("chatId poll");
    const payload = pollPayload(updated);

    emitToGroupMembers(group, "groupPollUpdated", payload);

    res.status(200).json({ success: true, ...payload });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};



// ── Mark a group chat as read (called while the group window is open) ───
export const markGroupSeen = async (req, res) => {
  try {
    const { chatId } = req.params;
    const userId = req.user._id;

    const group = await Group.findOne({ chatId }).select("members");
    if (!group) return res.status(404).json({ success: false, message: "Group not found" });
    if (!group.isAcceptedMember(userId)) {
      return res.status(403).json({ success: false, message: "You're not a member of this group" });
    }

    await Group.updateOne(
      { chatId },
      { $set: { [`unreadCounts.${userId.toString()}`]: 0 } }
    );

    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
// Which of these members have muted this sender's messages?
const getMutedSet = async (memberUserIds, senderId) => {
  const muted = await User.find({
    _id: { $in: memberUserIds },
    mutedUsers: { $elemMatch: { user: senderId, muteMessage: true } },
  }).select("_id").lean();
  return new Set(muted.map((u) => u._id.toString()));
};

// Same as emitToGroupMembers, but adds a per-member `muted` flag
const emitGroupMessage = (group, payload, senderId, mutedSet) => {
  const io = getIO();
  group.members.forEach((m) => {
    if (m.status !== "accepted") return;
    if (m.user.toString() === senderId.toString()) return;
    const sid = onlineUsers.get(m.user.toString());
    if (sid) {
      io.to(sid).emit("receiveGroupMessage", {
        ...payload,
        muted: mutedSet.has(m.user.toString()),
      });
    }
  });
};