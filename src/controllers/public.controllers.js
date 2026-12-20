import Post from "../models/post/post.model.js";
import User from "../models/user/user.model.js";

// ================= PUBLIC POSTS (no login) =================
// Used by the website's public /discover page so visitors, and search
// engines, can see real content without an account.
//
// Only posts that anyone could already see are returned:
//   - the author's account is NOT private
//   - the post is NOT "hidden from non-followers"
//   - no collaborator on the post has a private account
//
// Only safe fields are sent: no comments, no follower lists, no emails.
// Like counts are left out when the author chose to hide them.
export const getPublicPosts = async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 24, 1), 48);
    const page = Math.max(Number(req.query.page) || 1, 1);
    const skip = (page - 1) * limit;

    const privateIds = await User.find({ isPrivate: true }).distinct("_id");

    const posts = await Post.find({
      author: { $nin: privateIds },
      isHiddenFromNonFollowers: { $ne: true },
      collaborators: { $not: { $elemMatch: { user: { $in: privateIds } } } },
    })
      .select("author postType caption text media tags createdAt likes hideLikeCount")
      .populate("author", "username profilePic")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const safePosts = posts
      .filter((p) => p.author && p.author.username)
      .map((p) => ({
        _id: p._id,
        postType: p.postType,
        caption: p.caption || "",
        text: p.text || "",
        tags: Array.isArray(p.tags) ? p.tags.slice(0, 10) : [],
        createdAt: p.createdAt,
        media: (p.media || [])
          .filter((m) => m?.url)
          .map((m) => ({ url: m.url, type: m.type === "video" ? "video" : "image" })),
        author: {
          username: p.author.username,
          profilePic: p.author.profilePic || "",
        },
        likesCount: p.hideLikeCount ? null : (p.likes?.length || 0),
      }));

    res.set("Cache-Control", "public, max-age=60");
    res.status(200).json({
      success: true,
      posts: safePosts,
      hasMore: posts.length === limit,
    });
  } catch (error) {
    console.error("GET PUBLIC POSTS ERROR:", error);
    res.status(500).json({ success: false, message: "Could not load posts" });
  }
};