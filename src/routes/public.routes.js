import { getPublicPosts } from "../controllers/public.controllers.js";
import express from "express"
const PublicRouter=express.Router();

PublicRouter.get("/public-posts", getPublicPosts);

export default PublicRouter