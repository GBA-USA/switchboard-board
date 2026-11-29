// Shared test env. Never logs key values.
import fs from "fs";

export function boardUrl() {
  const b = (process.env.BOARD || "").trim().replace(/\/+$/, "");
  if (!b || b.includes("<BOARD_HOST>")) {
    throw new Error("Set BOARD to the Worker origin, e.g. https://switchboard.<subdomain>.workers.dev");
  }
  return b;
}

export function hubKey() {
  if (process.env.HUB_KEY) return process.env.HUB_KEY.trim();
  if (process.env.HUB_KEY_FILE) return fs.readFileSync(process.env.HUB_KEY_FILE, "utf8").trim();
  const legacy = `${process.env.HOME || ""}/switchboard/secrets/hub.key`;
  if (legacy && fs.existsSync(legacy)) return fs.readFileSync(legacy, "utf8").trim();
  throw new Error("Set HUB_KEY or HUB_KEY_FILE to the hub key (do not commit it).");
}
