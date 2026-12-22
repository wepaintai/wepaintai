import { v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { isPromptTooLong, MAX_PROMPT_LENGTH } from "./tokenPolicy";

const DEFAULT_PROMPT_LIMIT = 20;
const MIN_PROMPT_LIMIT = 1;
const MAX_PROMPT_LIMIT = 100;
export const MAX_USER_PROMPTS = 200;
const CLEAR_PROMPTS_BATCH_SIZE = 200;

export const addUserPrompt = mutation({
  args: {
    prompt: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Must be authenticated to save prompts");
    }

    const prompt = args.prompt.trim();
    if (prompt.length === 0) {
      throw new Error("Prompt cannot be empty");
    }
    if (isPromptTooLong(prompt)) {
      throw new Error(`Prompt is too long (max ${MAX_PROMPT_LENGTH} characters)`);
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_auth_id", (q) => q.eq("authId", identity.subject))
      .first();

    if (!user) {
      throw new Error("User not found");
    }

    const existingPrompt = await ctx.db
      .query("userPrompts")
      .withIndex("by_user_prompt", (q) =>
        q.eq("userId", user._id).eq("prompt", prompt)
      )
      .first();

    const now = Date.now();
    if (existingPrompt) {
      await ctx.db.patch(existingPrompt._id, {
        usageCount: existingPrompt.usageCount + 1,
        lastUsed: now,
      });
      return;
    }

    // Cap per-user prompt rows at MAX_USER_PROMPTS by evicting oldest entries
    const oldestPrompts = await ctx.db
      .query("userPrompts")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .order("asc")
      .take(MAX_USER_PROMPTS + 50);
    if (oldestPrompts.length >= MAX_USER_PROMPTS) {
      const toEvict = oldestPrompts.slice(0, oldestPrompts.length - MAX_USER_PROMPTS + 1);
      await Promise.all(toEvict.map((row) => ctx.db.delete(row._id)));
    }

    await ctx.db.insert("userPrompts", {
      userId: user._id,
      prompt,
      usageCount: 1,
      lastUsed: now,
      createdAt: now,
    });
  },
});

export const getUserPrompts = query({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_auth_id", (q) => q.eq("authId", identity.subject))
      .first();

    if (!user) {
      return [];
    }

    const rawLimit = args.limit ?? DEFAULT_PROMPT_LIMIT;
    const limit = Number.isFinite(rawLimit)
      ? Math.max(MIN_PROMPT_LIMIT, Math.min(MAX_PROMPT_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_PROMPT_LIMIT;

    const prompts = await ctx.db
      .query("userPrompts")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(limit);

    return prompts.map((p) => ({
      prompt: p.prompt,
      usageCount: p.usageCount,
      lastUsed: p.lastUsed,
    }));
  },
});

export const clearUserPrompts = mutation({
  args: {},
  returns: v.object({ deleted: v.number() }),
  handler: async (ctx): Promise<{ deleted: number }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Must be authenticated to clear prompts");
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_auth_id", (q) => q.eq("authId", identity.subject))
      .first();

    if (!user) {
      throw new Error("User not found");
    }

    const prompts = await ctx.db
      .query("userPrompts")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .take(CLEAR_PROMPTS_BATCH_SIZE);

    await Promise.all(prompts.map((prompt) => ctx.db.delete(prompt._id)));

    if (prompts.length === CLEAR_PROMPTS_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.userPrompts.clearUserPromptsBatch, {
        userId: user._id,
      });
    }

    return { deleted: prompts.length };
  },
});

export const clearUserPromptsBatch = internalMutation({
  args: {
    userId: v.id("users"),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const prompts = await ctx.db
      .query("userPrompts")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .take(CLEAR_PROMPTS_BATCH_SIZE);

    await Promise.all(prompts.map((prompt) => ctx.db.delete(prompt._id)));

    if (prompts.length === CLEAR_PROMPTS_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.userPrompts.clearUserPromptsBatch, {
        userId: args.userId,
      });
    }
    return null;
  },
});
