import User from "../models/user/user.model.js";
const idOf = (x) => String(x?._id ?? x);

export const canViewPost = async (post, viewerId) => {
  if (!post.author) return false;
  const me = String(viewerId);
  const authorId = idOf(post.author);
  if (authorId === me) return true;
  if ((post.collaborators || []).some(
   (c) => ["accepted", "pending"].includes(c.status) && c.user && idOf(c.user) === me)) return true;
  const author = await User.findById(authorId).select("isPrivate followers");
  if (!author) return false;
  if (author.followers.some((id) => String(id) === me)) return true;
  return !author.isPrivate && !post.isHiddenFromNonFollowers;
};

export const canViewProfilePosts = async (ownerId, viewerId) => {
  if (String(ownerId) === String(viewerId)) return true;
  const owner = await User.findById(ownerId).select("isPrivate followers");
  if (!owner) return false;
  return !owner.isPrivate || owner.followers.some((id) => String(id) === String(viewerId));
};