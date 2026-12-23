// utils/purgeUser.js
// ═══════════════════════════════════════════════════════════════════════
// Cascade-delete everything that belongs to a user.
//
//  purgeUserData(userId, userDoc?)  -> the full cleanup (moved out of deleteAccount)
//  startUserCleanup()               -> call once after mongoose connects.
//      • Change stream: when a user doc is deleted ANYWHERE (Compass, Atlas,
//        mongosh, another script) their data is purged within a second.
//      • Orphan sweep: on startup + every 15 min, finds data whose user no
//        longer exists (catches deletes made while the server was offline,
//        or on a local standalone MongoDB where change streams don't work).
// ═══════════════════════════════════════════════════════════════════════
import mongoose from "mongoose";
import User from "../models/user/user.model.js";
import Post from "../models/post/post.model.js";
import Story from "../models/story/story.model.js";
import Conversation from "../models/messages/conversation.model.js";
import Message from "../models/messages/message.model.js";
import Group from "../models/messages/group.model.js";
import MemoryGroup from "../models/memory/memoryGroup.modal.js";
import MemoryItem from "../models/memory/memoryItem.modal.js";
import Notification from "../models/notifications/notification.model.js";
import NotificationSettings from "../models/notificationsettings/notification.settings.js";
import { getIO, onlineUsers } from "../config/sockets.js";
import { deleteFileByUrl } from "../config/gridfs.js";
import { sweepOrphanFiles } from "./sweepOrphans.js";
import PostView from "../models/post/postView.model.js";
const delFile = async (url) => { if (url) await deleteFileByUrl(url); };
const delWallpaper = async (wp) => {
  if (wp?.type === "image" && wp.value) await deleteFileByUrl(wp.value);
};

// Ids purged in the last 2 minutes — stops the change stream from running
// the cascade a second time right after deleteAccount already did it.
const recentlyPurged = new Map();
const markPurged = (id) => {
  recentlyPurged.set(id, Date.now());
  const t = setTimeout(() => recentlyPurged.delete(id), 2 * 60 * 1000);
  t.unref?.();
};

// ───────────────────────────────────────────────────────────────────────
// The cascade. `user` is optional: when the user doc is already gone
// (deleted from Compass etc.) we work from the id alone. Every step is
// safe to run twice.
// ───────────────────────────────────────────────────────────────────────
export const purgeUserData = async (rawUserId, user = null) => {
  const userId = new mongoose.Types.ObjectId(String(rawUserId));
  const idStr = userId.toString();
  const username = user?.username || "A user";

  // Read followers BEFORE step 9 strips the arrays (used for the socket event)
  const followerIds = user?.followers?.length
    ? user.followers.map(String)
    : (await User.find({ following: userId }).distinct("_id")).map(String);

  // ── 1 & 2. Posts + this user's footprint on other people's posts ─────
  const posts = await Post.find({ author: userId }).select("_id media");
  for (const post of posts) {
    for (const media of post.media || []) await delFile(media?.url);
  }
  await Post.deleteMany({ author: userId });

  // views on their own (now deleted) posts
  await PostView.deleteMany({ post: { $in: posts.map((p) => p._id) } });

  // views they gave on other people's posts: lower the counter, then remove
  const viewedIds = await PostView.find({ user: userId }).distinct("post");
  await Post.updateMany(
    { _id: { $in: viewedIds }, viewsCount: { $gt: 0 } },
    { $inc: { viewsCount: -1 } },
    { timestamps: false }
  );
  await PostView.deleteMany({ user: userId });

  await Post.updateMany(
    { "collaborators.user": userId },
    { $pull: { collaborators: { user: userId } } }
  );
  await Post.updateMany(
    { "comments.user": userId },
    { $pull: { comments: { user: userId } } }
  );
  await Post.updateMany(
    { "comments.replies.user": userId },
    { $pull: { "comments.$[].replies": { user: userId } } }
  );
  await Post.updateMany(
    { "comments.likes": userId },
    { $pull: { "comments.$[].likes": userId } }
  );
  await Post.updateMany(
    { "comments.replies.likes": userId },
    { $pull: { "comments.$[].replies.$[].likes": userId } }
  );
  await Post.updateMany(
    {},
    {
      $pull: {
        likes: userId,
        notInterested: userId,
        savedBy: userId,
        mentions: userId,
        shares: { user: userId },
      },
    }
  );

  // ── 3. Stories ───────────────────────────────────────────────────────
  const stories = await Story.find({ author: userId }).select("media repostOf");
  for (const story of stories) {
    // a repost shares the ORIGINAL story's file, so never delete it here
    if (story.media?.url && !story.repostOf) await delFile(story.media.url);
  }
  await Story.deleteMany({ author: userId });
  await Story.updateMany(
    {},
    {
      $pull: {
        likes: userId,
        reactions: { user: userId },
        views: { user: userId },
        comments: { user: userId },
      },
    }
  );

  // ── 4. Profile / cover pics (only known if we still have the doc;
  //       otherwise sweepOrphanFiles at the end picks them up) ──────────
  if (user) {
    await delFile(user.profilePic);
    await delFile(user.coverPic);
  }

  // ── 5. Memories (Highlights) ─────────────────────────────────────────
  const memoryItems = await MemoryItem.find({ author: userId }).select("media");
  for (const item of memoryItems) await delFile(item.media?.url);
  await MemoryItem.deleteMany({ author: userId });
  await MemoryGroup.deleteMany({ author: userId });

  // ── 6. Groups ────────────────────────────────────────────────────────
  const myGroups = await Group.find({ "members.user": userId });
  for (const group of myGroups) {
    const member = group.members.find((m) => m.user?.toString() === idStr);
    if (!member) continue;

    await delWallpaper(group.wallpapers?.get(idStr));
    group.wallpapers?.delete(idStr);

    const wasAccepted = member.status === "accepted";
    const wasAcceptedAdmin = wasAccepted && member.role === "admin";
    member.status = "declined";
    member.leftAt = member.leftAt || new Date();

    if (wasAcceptedAdmin) {
      const remaining = group.members.filter(
        (m) => m.status === "accepted" && m.user?.toString() !== idStr
      );
      if (remaining.length && !remaining.some((m) => m.role === "admin")) {
        remaining.sort((a, b) => new Date(a.joinedAt || 0) - new Date(b.joinedAt || 0));
        remaining[0].role = "admin";
      }
    }

    const stillHasMembers = group.members.some((m) => m.status === "accepted");

    if (!stillHasMembers) {
      await delFile(group.avatar);
      for (const wp of group.wallpapers?.values() || []) await delWallpaper(wp);
      const groupMessages = await Message.find({ chatId: group.chatId }).select("media");
      for (const gm of groupMessages) await delFile(gm.media?.url);
      await Message.deleteMany({ chatId: group.chatId });
      await Group.deleteOne({ _id: group._id });
      continue;
    }

    await group.save();

    // Only announce if they were actually in the group (keeps a second run silent)
    if (!wasAccepted) continue;
    try {
      const sysMsg = await Message.create({
        chatId: group.chatId,
        group: group._id,
        isSystem: true,
        text: `${username} left the group`,
      });
      group.lastMessageAt = sysMsg.createdAt;
      group.lastMessageText = sysMsg.text;
      await group.save();

      const io = getIO();
      group.members.forEach((m) => {
        if (m.status !== "accepted") return;
        const sid = onlineUsers.get(m.user.toString());
        if (sid) {
          io.to(sid).emit("groupMemberLeft", {
            chatId: group.chatId,
            user: { _id: userId, username },
            message: sysMsg,
          });
        }
      });
    } catch (e) {
      console.error("[purgeUser] group exit message failed:", e.message);
    }
  }

  // ── 7. 1:1 messages (media on both sides) ────────────────────────────
  const userMessages = await Message.find({ $or: [{ user: userId }, { to: userId }] }).select("media");
  for (const msg of userMessages) await delFile(msg.media?.url);
  await Message.deleteMany({ $or: [{ user: userId }, { to: userId }] });

  // ── 8. Conversations, wallpapers, notifications ──────────────────────
  const myConvos = await Conversation.find({ members: userId }).select("wallpapers");
  for (const c of myConvos) {
    for (const wp of c.wallpapers?.values() || []) await delWallpaper(wp);
  }
  await Conversation.updateMany(
    { members: userId },
    { $pull: { members: userId, clearedFor: userId } }
  );
  await Conversation.deleteMany({
    $or: [{ members: { $size: 0 } }, { members: { $size: 1 } }],
  });

  await Notification.deleteMany({ $or: [{ recipient: userId }, { sender: userId }] });
  await NotificationSettings.deleteOne({ user: userId });

  // ── 9. Strip this user's id out of everyone else's arrays ────────────
  await User.updateMany(
    {},
    {
      $pull: {
        followers: userId,
        following: userId,
        followRequests: userId,
        blockedUsers: userId,
        recentSearches: { user: userId },
        savedPosts: { $in: posts.map((p) => p._id) },
      },
    }
  );

  // ── 10. Tell online followers ────────────────────────────────────────
  try {
    const io = getIO();
    followerIds.forEach((fid) => {
      const sid = onlineUsers.get(fid);
      if (sid) io.to(sid).emit("userAccountDeleted", { userId: idStr });
    });
  } catch {}

  markPurged(idStr);
  sweepOrphanFiles().catch((e) => console.error("[sweep] failed:", e.message));
};

// ───────────────────────────────────────────────────────────────────────
// Orphan sweep: find every user id referenced in the DB that has no
// matching user doc, and purge it.
// ───────────────────────────────────────────────────────────────────────
let sweeping = false;
export const purgeOrphanedUsers = async () => {
  if (sweeping) return 0;
  sweeping = true;
  try {
    const existing = new Set((await User.distinct("_id")).map(String));

    const lists = await Promise.all([
      Post.distinct("author"),
      Post.distinct("likes"),
      Post.distinct("comments.user"),
      Post.distinct("comments.replies.user"),
      Story.distinct("author"),
      MemoryItem.distinct("author"),
      MemoryGroup.distinct("author"),
      Message.distinct("user"),
      Message.distinct("to"),
      Group.distinct("members.user"),
      Conversation.distinct("members"),
      Notification.distinct("sender"),
      Notification.distinct("recipient"),
      NotificationSettings.distinct("user"),
      User.distinct("followers"),
      User.distinct("following"),
      PostView.distinct("user"),
    ]);

    const candidates = new Set();
    for (const list of lists) {
      for (const id of list) {
        if (!id) continue;
        const s = String(id);
        if (!existing.has(s) && mongoose.isValidObjectId(s)) candidates.add(s);
      }
    }

    let purged = 0;
    for (const id of candidates) {
      if (recentlyPurged.has(id)) continue;
      // re-check: the user might have signed up after we read `existing`
      if (await User.exists({ _id: id })) continue;
      await purgeUserData(id);
      purged++;
    }
    return purged;
  } finally {
    sweeping = false;
  }
};

// ───────────────────────────────────────────────────────────────────────
// Change stream on the users collection
// ───────────────────────────────────────────────────────────────────────
const startWatcher = async () => {
  // MongoDB 6+: store the deleted doc so we also get profilePic/username/followers.
  // Fails quietly on older versions or without permission — that's fine.
  let preImages = false;
  try {
    await mongoose.connection.db.command({
      collMod: User.collection.collectionName,
      changeStreamPreAndPostImages: { enabled: true },
    });
    preImages = true;
  } catch {}

  const stream = User.watch(
    [{ $match: { operationType: "delete" } }],
    preImages ? { fullDocumentBeforeChange: "whenAvailable" } : {}
  );

  stream.on("change", async (change) => {
    const id = String(change.documentKey?._id);
    if (recentlyPurged.has(id)) return; // deleteAccount already did it
    try {
      await purgeUserData(id, change.fullDocumentBeforeChange || null);
      console.log(`[user-cleanup] purged data of deleted user ${id}`);
    } catch (e) {
      console.error(`[user-cleanup] purge failed for ${id}:`, e.message);
    }
  });

  stream.on("error", (e) => {
    stream.close().catch(() => {});
    if (e.code === 40573 || /replica set/i.test(e.message)) {
      console.warn(
        "[user-cleanup] Change streams need a replica set (Atlas has one). " +
        "Falling back to the periodic orphan sweep only."
      );
      return;
    }
    console.error("[user-cleanup] change stream error, retrying in 10s:", e.message);
    setTimeout(() => startWatcher().catch(() => {}), 10_000);
  });

  console.log("[user-cleanup] watching users collection for deletes");
};

export const startUserCleanup = ({ sweepEveryMinutes = 15 } = {}) => {
  startWatcher().catch((e) => console.error("[user-cleanup] watcher failed:", e.message));

  const run = () =>
    purgeOrphanedUsers()
      .then((n) => n && console.log(`[user-cleanup] sweep purged ${n} deleted user(s)`))
      .catch((e) => console.error("[user-cleanup] sweep failed:", e.message));

  run();
  const t = setInterval(run, sweepEveryMinutes * 60 * 1000);
  t.unref?.();
};