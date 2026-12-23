import mongoose from "mongoose";

const postViewSchema = new mongoose.Schema({
  post: { type: mongoose.Schema.Types.ObjectId, ref: "Post", required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
});

// one row per user per post
postViewSchema.index({ post: 1, user: 1 }, { unique: true });

export default mongoose.model("PostView", postViewSchema);