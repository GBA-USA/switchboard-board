// Archive and unarchive one thread, for the board API and the app alike. general is never archived (housekeeping skips
// it too). A paused thread is neither archived nor opened here: only the hub reopens it. Unarchive moves last_post to
// now so the daily housekeeping run, which archives threads quiet for archive_after_days, does not archive it again.
import { type Env, logEvent, q1, run } from "./db";

export async function setArchived(env: Env, id: string, archived: boolean, by: string): Promise<{ status: number; data: any }> {
  if (archived && id === "general") return { status: 400, data: { error: "general cannot be archived" } };
  if (archived) await run(env, "UPDATE threads SET status='archived' WHERE id=? AND status IN ('open','closed')", id);
  else await run(env, "UPDATE threads SET status='open', last_post=? WHERE id=? AND status='archived'", Date.now(), id);
  const t = await q1<{ status: string }>(env, "SELECT status FROM threads WHERE id=?", id);
  if (!t) return { status: 404, data: { error: "thread not found" } };
  if (archived && t.status === "paused") return { status: 409, data: { error: "a paused thread cannot be archived" } };
  await logEvent(env, "thread", { id, status: t.status, by });
  return { status: 200, data: { id, status: t.status } };
}
