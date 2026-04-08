import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { tokensTable, workersTable, dailyStatsTable } from "@workspace/db/schema";
import { eq, and, inArray, sql } from "drizzle-orm";
import { requireApiKey } from "../middlewares/auth";
import { requireAdmin } from "../middlewares/admin";
import { logBus } from "../lib/logBus";

const router: IRouter = Router();

function getTodayDate(): string {
  return new Date().toISOString().split("T")[0];
}

router.post("/tokens/save", requireApiKey, async (req: Request, res: Response) => {
  const { token, email, accountPass, workerKey, status } = req.body;

  if (!token) {
    res.status(400).json({ error: "token is required" });
    return;
  }

  const tokenStatus: string = (status || "VALID").toUpperCase();

  const [worker] = workerKey
    ? await db.select().from(workersTable).where(eq(workersTable.workerKey, workerKey)).limit(1)
    : [null];

  const existing = await db.select().from(tokensTable).where(eq(tokensTable.token, token)).limit(1);

  if (existing.length > 0) {
    await db
      .update(tokensTable)
      .set({ status: tokenStatus, checkedAt: new Date() })
      .where(eq(tokensTable.token, token));
    res.json({ success: true, updated: true });
    return;
  }

  await db.insert(tokensTable).values({
    token,
    email: email || null,
    accountPass: accountPass || null,
    status: tokenStatus,
    workerId: worker ? worker.id : null,
    workerKey: workerKey || null,
  });

  if (worker) {
    const today = getTodayDate();
    const validInc = tokenStatus === "VALID" ? 1 : 0;
    const lockedInc = tokenStatus === "LOCKED" ? 1 : 0;
    const invalidInc = tokenStatus === "INVALID" ? 1 : 0;

    const existingStats = await db
      .select()
      .from(dailyStatsTable)
      .where(and(eq(dailyStatsTable.workerId, worker.id), eq(dailyStatsTable.date, today)))
      .limit(1);

    if (existingStats.length > 0) {
      await db
        .update(dailyStatsTable)
        .set({
          tokensGenerated: sql`${dailyStatsTable.tokensGenerated} + 1`,
          tokensValid: sql`${dailyStatsTable.tokensValid} + ${validInc}`,
          tokensLocked: sql`${dailyStatsTable.tokensLocked} + ${lockedInc}`,
          tokensInvalid: sql`${dailyStatsTable.tokensInvalid} + ${invalidInc}`,
        })
        .where(and(eq(dailyStatsTable.workerId, worker.id), eq(dailyStatsTable.date, today)));
    } else {
      await db.insert(dailyStatsTable).values({
        workerId: worker.id,
        date: today,
        tokensGenerated: 1,
        tokensValid: validInc,
        tokensLocked: lockedInc,
        tokensInvalid: invalidInc,
      });
    }

    const statusIcon = tokenStatus === "VALID" ? "+" : tokenStatus === "LOCKED" ? "!" : "-";
    logBus.info(`[${statusIcon}] Token saved by ${worker.discordUsername} — status: ${tokenStatus}`);
  }

  res.json({ success: true, created: true });
});

router.get("/tokens/fetch", requireApiKey, requireAdmin, async (req: Request, res: Response) => {
  const { workerKey, discordId, status } = req.query as Record<string, string>;

  let query = db.select({
    id: tokensTable.id,
    token: tokensTable.token,
    email: tokensTable.email,
    accountPass: tokensTable.accountPass,
    status: tokensTable.status,
    workerKey: tokensTable.workerKey,
    createdAt: tokensTable.createdAt,
    checkedAt: tokensTable.checkedAt,
    discordUsername: workersTable.discordUsername,
  })
    .from(tokensTable)
    .leftJoin(workersTable, eq(tokensTable.workerId, workersTable.id));

  const conditions = [];

  if (workerKey) conditions.push(eq(tokensTable.workerKey, workerKey));
  if (discordId) conditions.push(eq(workersTable.discordId, discordId));
  if (status) conditions.push(eq(tokensTable.status, status.toUpperCase()));

  const results = conditions.length > 0
    ? await query.where(and(...conditions))
    : await query;

  res.json({ tokens: results, count: results.length });
});

router.delete("/tokens/user/:discordId", requireApiKey, requireAdmin, async (req: Request, res: Response) => {
  const { discordId } = req.params;

  if (!discordId) {
    res.status(400).json({ error: "discordId is required" });
    return;
  }

  // Find the worker by Discord ID
  const [worker] = await db
    .select()
    .from(workersTable)
    .where(eq(workersTable.discordId, discordId))
    .limit(1);

  if (!worker) {
    res.status(404).json({ error: "No worker found for that Discord user" });
    return;
  }

  // Delete all tokens belonging to this worker
  const deleted = await db
    .delete(tokensTable)
    .where(eq(tokensTable.workerId, worker.id))
    .returning({ id: tokensTable.id });

  logBus.info(`[RESET] Deleted ${deleted.length} tokens for worker ${worker.discordUsername} (${discordId})`);

  res.json({ success: true, deleted: deleted.length, discordId, username: worker.discordUsername });
});

router.post("/tokens/check", requireApiKey, requireAdmin, async (req: Request, res: Response) => {
  const { tokens } = req.body as { tokens: string[] };

  if (!tokens || !Array.isArray(tokens) || tokens.length === 0) {
    res.status(400).json({ error: "tokens array is required" });
    return;
  }

  const results = await db
    .select()
    .from(tokensTable)
    .where(inArray(tokensTable.token, tokens));

  const response = tokens.map((t) => {
    const found_token = results.find((r) => r.token === t);
    return {
      token: t,
      status: found_token ? found_token.status : "NOT_IN_DB",
      email: found_token?.email || null,
      checkedAt: found_token?.checkedAt || null,
    };
  });

  res.json({ results: response });
});

export default router;
