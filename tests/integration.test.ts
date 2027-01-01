/**
 * End-to-end check of scheduling, sending, done/snooze and escalation against an
 * in-memory Postgres (PGlite). Emails are intercepted instead of sent.
 * Run: npm test
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

process.env.RESEND_API_KEY = "re_test";
process.env.NOTIFY_EMAIL = "me@example.com";
process.env.AUTH_SECRET = "test-secret-test-secret-test-secret";
process.env.APP_URL = "https://example.test";
delete process.env.QSTASH_TOKEN;
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;

const sent: { subject: string; html: string; attachments?: { filename: string; content: unknown }[] }[] = [];
const tgCalls: { method: string; body: Record<string, unknown> }[] = [];
const aiCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (String(url).includes("api.resend.com")) {
    const b = JSON.parse(String(init?.body));
    sent.push({ subject: b.subject, html: b.html, attachments: b.attachments });
    return new Response(JSON.stringify({ id: `email_${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (String(url).includes("generativelanguage.googleapis.com")) {
    aiCalls.push("gemini:" + String(url).split("/models/")[1].split(":")[0]);
    return new Response(JSON.stringify({ error: { code: 503, message: "overloaded" } }), { status: 503 });
  }
  if (String(url).includes("api.anthropic.com")) {
    aiCalls.push("claude:" + JSON.parse(String(init?.body)).model);
    const text = '"reminders":[{"title":"Call mom","date":"2026-11-20","time":"19:00","recurrence":"none","interval":1,"priority":"normal"}],"transactions":[{"type":"expense","amount":50,"category":"Food","note":"Tea","date":"2026-11-19"}]}';
    return new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  const tgMatch = String(url).match(/api\.telegram\.org\/bot[^/]+\/(\w+)/);
  if (tgMatch) {
    tgCalls.push({ method: tgMatch[1], body: JSON.parse(String(init?.body || "{}")) });
    const result = tgMatch[1] === "getMe" ? { id: 1, username: "test_bot", first_name: "Remindo" } : { message_id: tgCalls.length, chat: { id: 42 } };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(url as string, init);
}) as typeof fetch;

async function main() {
  const pg = new PGlite();
  for (const file of ["drizzle/0000_init.sql", "drizzle/0001_expenses.sql", "drizzle/0002_notifications.sql", "drizzle/0003_tasks.sql", "drizzle/0004_money_plus.sql", "drizzle/0005_life.sql", "drizzle/0006_sync.sql", "drizzle/0007_splits.sql", "drizzle/0008_undo.sql", "drizzle/0009_credit_cards.sql", "drizzle/0010_savings.sql", "drizzle/0011_shared_card_limit.sql", "drizzle/0012_autopay.sql", "drizzle/0013_sip_frequency.sql", "drizzle/0014_savings_interest.sql", "drizzle/0015_balance_checks.sql", "drizzle/0016_box_challenge.sql"])
    for (const stmt of readFileSync(file, "utf8").split("--> statement-breakpoint")) await pg.exec(stmt);
  const schema = await import("../src/db/schema");
  (globalThis as Record<string, unknown>).__testDb = drizzle(pg, { schema });

  const { db, reminders, deliveries, completions } = await import("../src/db");
  const { inputToRow } = await import("../src/lib/reminder-input");
  const S = await import("../src/lib/scheduler");
  const { sendDailyDigest } = await import("../src/lib/digest");
  const { and, eq } = await import("drizzle-orm");

  const now = new Date();
  const local = (offsetMin: number) => {
    const d = new Date(now.getTime() + offsetMin * 60000);
    const f = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
    const g = (t: string) => f.find((p) => p.type === t)!.value;
    return { date: `${g("year")}-${g("month")}-${g("day")}`, time: `${g("hour")}:${g("minute")}` };
  };

  // 1. A high-priority reminder due 1 minute ago with lead times -> the on-time alert is sent by planning.
  const due = local(-1);
  const [r1] = await db().insert(reminders).values(inputToRow({ title: "Pay electricity bill", ...due, recurrence: "none", interval: 1, priority: "high" })).returning();
  const plan = await S.planAndQueue({ reminderIds: [r1.id] });
  console.log("plan r1", plan);
  assert.equal(sent.length, 1, "on-time alert sent immediately");
  assert.match(sent[0].subject, /Pay electricity bill/);
  assert.match(sent[0].html, /api\/action\?t=/);

  // Escalation was queued for high priority.
  const esc = await db().select().from(deliveries).where(eq(deliveries.kind, "escalation"));
  assert.equal(esc.length, 1, "escalation queued");

  // Re-planning is idempotent.
  await S.planAndQueue({ reminderIds: [r1.id] });
  assert.equal(sent.length, 1, "no duplicate send");

  // 2. Mark done -> escalation cancelled, one-off becomes done.
  const [d1] = await db().select().from(deliveries).where(eq(deliveries.reminderId, r1.id));
  await S.completeOccurrence(r1.id, d1.occurrenceAt);
  const [after] = await db().select().from(reminders).where(eq(reminders.id, r1.id));
  assert.equal(after.status, "done");
  const [escAfter] = await db().select().from(deliveries).where(eq(deliveries.kind, "escalation"));
  assert.equal(escAfter.status, "cancelled");
  assert.equal(await S.sendDelivery(escAfter.id), "skipped");

  // 3. Daily recurring reminder in 30 min: queued, not sent; sweep doesn't send early.
  const later = local(30);
  const [r2] = await db().insert(reminders).values(inputToRow({ title: "Stand-up", ...later, recurrence: "daily", interval: 1, priority: "normal" })).returning();
  await S.planAndQueue({ reminderIds: [r2.id] });
  const r2d = await db().select().from(deliveries).where(eq(deliveries.reminderId, r2.id));
  assert.ok(r2d.length >= 2, "today and tomorrow occurrences planned in 48h window");
  assert.ok(r2d.every((d) => d.status === "queued"));
  await S.sweep();
  assert.equal(sent.length, 1, "sweep doesn't send future alerts");

  // Simulate time passing: sweep 35 min later sends the missed one (QStash absent/failed).
  const res = await S.sweep(new Date(now.getTime() + 35 * 60000));
  console.log("sweep later", res);
  assert.equal(sent.length, 2, "sweep catches overdue alert");
  assert.match(sent[1].subject, /Stand-up/);

  // 4. Snooze creates a new alert; done for one occurrence keeps the series active.
  const first = r2d.sort((a, b) => +a.occurrenceAt - +b.occurrenceAt)[0];
  const until = await S.snoozeOccurrence(r2.id, first.occurrenceAt, 15);
  assert.ok(until);
  await S.completeOccurrence(r2.id, first.occurrenceAt);
  const [r2after] = await db().select().from(reminders).where(eq(reminders.id, r2.id));
  assert.equal(r2after.status, "active", "recurring stays active");
  const snoozeRow = (await db().select().from(deliveries).where(eq(deliveries.kind, "snooze")))[0];
  assert.equal(snoozeRow.status, "cancelled", "done cancels pending snooze");
  assert.equal((await db().select().from(completions)).length, 2);

  // 5. Birthday with week/day lead times.
  const bday = local(3 * 24 * 60);
  const [r3] = await db().insert(reminders).values(inputToRow({ title: "Ammu's birthday", date: bday.date, time: null, recurrence: "yearly", interval: 1, priority: "high" })).returning();
  assert.deepEqual(r3.leadTimes, [10080, 1440, 0]);

  // 6. Agenda + digest.
  const ag = await S.agenda(new Date(now.getTime() - 86400000), new Date(now.getTime() + 10 * 86400000));
  assert.ok(ag.find((a) => a.title === "Ammu's birthday"));
  const dg = await sendDailyDigest(now);
  console.log("digest", dg, sent.at(-1)?.subject);
  assert.match(sent.at(-1)!.subject, /Today/);

  // 7. Action tokens round-trip.
  const { verifyToken } = await import("../src/lib/auth");
  const token = decodeURIComponent(sent[1].html.match(/t=([^"&]+)/)![1]);
  const p = await verifyToken<{ did: string; act: string }>(token);
  assert.equal(p?.act, "done");

  // 8. Expenses: budgets, alerts, bill → expense, digest spending.
  const F = await import("../src/lib/finance");
  const { transactions, budgetAlerts } = await import("../src/db");
  const { TOTAL_BUDGET } = await import("../src/lib/money");
  const todayStr = local(0).date;
  const month = todayStr.slice(0, 7);
  await F.setBudgets({ [TOTAL_BUDGET]: 1000, Food: 300 });
  await db().insert(transactions).values([
    F.inputToTxRow({ type: "expense", amount: 250, category: "Food", date: todayStr }),
    F.inputToTxRow({ type: "income", amount: 50000, category: "Salary", date: todayStr }),
  ]);
  const before = sent.length;
  await F.checkBudgetAlerts([month]);
  assert.equal(sent.length, before + 1, "Food 83% -> one 80% alert");
  assert.match(sent.at(-1)!.subject, /Food budget/);
  await F.checkBudgetAlerts([month]);
  assert.equal(sent.length, before + 1, "alert not repeated");
  await db().insert(transactions).values(F.inputToTxRow({ type: "expense", amount: 800, category: "Rent", date: todayStr }));
  await F.checkBudgetAlerts([month]);
  const alerts = await db().select().from(budgetAlerts);
  assert.ok(alerts.find((a) => a.category === TOTAL_BUDGET && a.threshold === 100), "total over budget alert");

  const ins = await F.insights(month);
  assert.equal(ins.spent, 105000);
  assert.equal(ins.income, 5000000);
  assert.equal(ins.byCategory[0].category, "Rent");

  // Bill reminder with amount -> log payment once.
  const [bill] = await db().insert(reminders).values(inputToRow({ title: "Pay rent", ...local(60), recurrence: "monthly", interval: 1, priority: "high", amount: 15000 })).returning();
  assert.equal(bill.amountPaise, 1500000);
  const occ = bill.dueAt;
  const l1 = await F.logReminderPayment(bill.id, occ);
  const l2 = await F.logReminderPayment(bill.id, occ);
  assert.ok("transaction" in l1 && !l1.already && l1.transaction?.category === "Rent");
  assert.ok("already" in l2 && l2.already, "no double logging");
  const ag2 = await S.agenda(new Date(occ.getTime() - 1000), new Date(occ.getTime() + 1000));
  assert.ok(ag2.find((x) => x.reminderId === bill.id)?.paid, "agenda shows paid");

  await sendDailyDigest(new Date());
  assert.match(sent.at(-1)!.html, /This month/);
  assert.match(F.toCsv(await F.listAllTransactions()), /Date,Type,Amount/);

  // Parser: money vs reminders offline.
  const { parseLocally } = await import("../src/lib/parse");
  assert.equal(parseLocally("Spent 450 on lunch").transactions[0].category, "Food");
  assert.equal(parseLocally("Call mom tomorrow at 7pm").reminders.length, 1);

  // 9. Phase 1: channels, quiet hours, Telegram, evening review, error alerts.
  const Set_ = await import("../src/lib/settings");
  const { vapidKeys } = await import("../src/lib/push");
  const keys = await vapidKeys();
  assert.ok(keys.publicKey.length > 40, "VAPID keys auto-generated");
  assert.deepEqual(await vapidKeys(), keys, "VAPID keys stable");

  const q = { enabled: true, start: "23:00", end: "07:00" };
  const at = (hhmm: string) => new Date(`2026-11-19T${hhmm}:00+05:30`);
  assert.equal(Set_.inQuietHours(q, at("23:30")), true);
  assert.equal(Set_.inQuietHours(q, at("06:59")), true);
  assert.equal(Set_.inQuietHours(q, at("07:00")), false);
  assert.equal(Set_.inQuietHours(q, at("14:00")), false);
  assert.equal(Set_.inQuietHours({ ...q, enabled: false }, at("23:30")), false);

  await Set_.setSetting("telegram", { token: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", chatId: 42, chatName: "Hashir" });
  // Quiet window that always includes "now": normal reminders skip Telegram, high ones don't.
  const nowHM = local(0).time;
  const endHM = local(120).time;
  await Set_.setSetting("prefs", { ...Set_.DEFAULT_PREFS, quietHours: { enabled: true, start: local(-60).time, end: endHM } });
  void nowHM;
  const [quietR] = await db().insert(reminders).values(inputToRow({ title: "Water plants", ...local(-1), recurrence: "none", interval: 1, priority: "normal" })).returning();
  const tgBefore = tgCalls.length;
  const emailsBefore = sent.length;
  await S.planAndQueue({ reminderIds: [quietR.id] });
  assert.equal(sent.length, emailsBefore + 1, "email still sent in quiet hours");
  assert.equal(tgCalls.length, tgBefore, "telegram held in quiet hours");
  const [heldRow] = await db().select().from(deliveries).where(eq(deliveries.reminderId, quietR.id));
  assert.equal(heldRow.held, true);

  const [loudR] = await db().insert(reminders).values(inputToRow({ title: "Pay credit card", ...local(-1), recurrence: "none", interval: 1, priority: "high", amount: 5000 })).returning();
  await S.planAndQueue({ reminderIds: [loudR.id] });
  const msg = tgCalls.filter((c) => c.method === "sendMessage").at(-1)!;
  assert.match(String(msg.body.text), /Pay credit card/);
  const kb = (msg.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat();
  assert.ok(kb.find((b) => b.callback_data.startsWith("a:log:")), "bill shows Log button");
  assert.ok(kb.every((b) => Buffer.byteLength(b.callback_data) <= 64), "callback_data within Telegram limit");

  // Tap "Done" in Telegram via the real webhook route.
  const { webhookSecret } = await import("../src/lib/telegram");
  const hook = await import("../src/app/api/telegram/webhook/route");
  const doneBtn = kb.find((b) => b.callback_data.startsWith("a:done:"))!;
  const call = (update: object, secret = webhookSecret()) =>
    hook.POST(new Request("https://x/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update) }));
  assert.equal((await call({}, "wrong")).status, 403, "webhook rejects bad secret");
  await call({ callback_query: { id: "cb1", data: doneBtn.callback_data, from: { id: 42 }, message: { message_id: 7, chat: { id: 42 }, text: "❗ Pay credit card" } } });
  const [loudAfter] = await db().select().from(reminders).where(eq(reminders.id, loudR.id));
  assert.equal(loudAfter.status, "done", "Telegram Done marks reminder done");
  const edit = tgCalls.filter((c) => c.method === "editMessageText").at(-1)!;
  assert.match(JSON.stringify(edit.body), /a:log:/, "offers Log after Done");

  // A stranger's chat is ignored; the owner's text becomes a draft with Save/Cancel.
  const before2 = tgCalls.length;
  await call({ message: { message_id: 1, chat: { id: 999 }, text: "Spent 100 on tea" } });
  assert.equal(tgCalls.length, before2, "other chats ignored");
  await call({ message: { message_id: 2, chat: { id: 42 }, text: "Spent 100 on tea" } });
  const draftMsg = tgCalls.filter((c) => c.method === "sendMessage").at(-1)!;
  assert.match(String(draftMsg.body.text), /₹100/);
  const saveBtn = (draftMsg.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0][0];
  const txBefore = (await F.listAllTransactions()).length;
  await call({ callback_query: { id: "cb2", data: saveBtn.callback_data, from: { id: 42 }, message: { message_id: 8, chat: { id: 42 }, text: "draft" } } });
  assert.equal((await F.listAllTransactions()).length, txBefore + 1, "Save creates the expense");
  await call({ callback_query: { id: "cb3", data: saveBtn.callback_data, from: { id: 42 }, message: { message_id: 8, chat: { id: 42 }, text: "draft" } } });
  assert.equal((await F.listAllTransactions()).length, txBefore + 1, "double tap doesn't duplicate");

  // Linking flow.
  await Set_.setSetting("telegram", { token: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", linkCode: "abc123", linkExpires: Date.now() + 60000 });
  await call({ message: { message_id: 3, chat: { id: 77, first_name: "Hashir" }, text: "/start wrong" } });
  assert.equal((await Set_.getTelegram()).chatId, undefined, "wrong code doesn't link");
  await call({ message: { message_id: 4, chat: { id: 77, first_name: "Hashir" }, text: "/start abc123" } });
  assert.equal((await Set_.getTelegram()).chatId, 77, "correct code links chat");

  // Evening review + morning "while you slept".
  const { sendEveningReview } = await import("../src/lib/digest");
  const ev = await sendEveningReview(new Date());
  assert.match(sent.at(-1)!.subject, /🌙/);
  console.log("evening", ev);
  await Set_.setSetting("prefs", Set_.DEFAULT_PREFS);
  await sendDailyDigest(new Date());
  assert.match(sent.at(-1)!.html, /While you slept/);

  // Error alerts: at most one per job per hour.
  const { reportError } = await import("../src/lib/errors");
  const e1 = sent.length;
  await reportError("test job", "boom");
  await reportError("test job", "boom again");
  assert.equal(sent.length, e1 + 1, "error alert rate-limited");

  // 10. AI fallback chain: Gemini busy → backup Gemini busy → Claude.
  const { parsePrompt } = await import("../src/lib/parse");
  process.env.GEMINI_API_KEY = "test";
  process.env.ANTHROPIC_API_KEY = "test";
  const viaClaude = await parsePrompt("Call mom tomorrow 7pm and spent 50 on tea");
  assert.equal(viaClaude.engine, "claude");
  assert.deepEqual(aiCalls, ["gemini:gemini-flash-lite-latest", "gemini:gemini-flash-latest", "claude:claude-haiku-5-5"]);
  assert.equal(viaClaude.reminders.length + viaClaude.transactions.length, 2);
  delete process.env.ANTHROPIC_API_KEY;
  const offline = await parsePrompt("Call mom tomorrow at 7pm and spent 50 on tea");
  assert.equal(offline.engine, "local");
  assert.equal(offline.reminders.length, 1, "offline splits the reminder");
  assert.equal(offline.transactions.length, 1, "offline splits the expense");
  assert.doesNotMatch(offline.warning || "", /\{|503/, "friendly warning, no raw error");
  delete process.env.GEMINI_API_KEY;

  // 11. Phase 2: tasks, focus carry-over, calendar, search.
  const T = await import("../src/lib/tasks");
  const day1 = new Date("2026-11-19T06:00:00Z"); // 11:30 IST
  const day2 = new Date("2026-11-20T06:00:00Z");
  const [milk, report, someday] = await T.createTasks(
    [
      { title: "Buy milk", focus: true, priority: "normal" },
      { title: "Finish report", dueDate: "2026-11-20", focus: false, priority: "high" },
      { title: "Learn guitar", focus: false, priority: "low" },
    ],
    day1,
  );
  let focus = T.focusFrom(await T.listTasks(day1), day1);
  assert.deepEqual(focus.map((t) => t.title), ["Buy milk"], "only starred task in today's focus");
  focus = T.focusFrom(await T.listTasks(day2), day2);
  assert.deepEqual(focus.map((t) => t.title).sort(), ["Buy milk", "Finish report"], "unfinished star carries over; due-today joins");
  assert.equal(focus.find((t) => t.title === "Buy milk")!.carried, true);
  await T.updateTask(milk.id, { done: true }, day2);
  focus = T.focusFrom(await T.listTasks(new Date()), new Date());
  assert.ok(!focus.find((t) => t.id === someday.id), "someday task not in focus");
  const sum = await T.taskDaySummary(new Date());
  assert.ok(sum.doneToday.find((t) => t.id === milk.id), "done-today summary");
  void report;

  const cal = await import("../src/app/api/calendar/route");
  const calRes = await (await cal.GET(new Request("https://x/api/calendar?from=2026-11-16&to=2026-11-22"))).json();
  assert.ok(calRes.days["2026-11-20"].tasks.find((t: { title: string }) => t.title === "Finish report"), "calendar shows task due");
  const todayKey = local(0).date;
  if (todayKey >= "2026-11-16" && todayKey <= "2026-11-22") assert.ok(calRes.days[todayKey]?.spent > 0, "calendar shows spend");
  assert.equal((await cal.GET(new Request("https://x/api/calendar?from=2026-01-01&to=2026-12-31"))).status, 400, "range capped");

  const search = await import("../src/app/api/search/route");
  const sr = await (await search.GET(new Request("https://x/api/search?q=report"))).json();
  assert.equal(sr.tasks[0].title, "Finish report");
  const byAmount = await (await search.GET(new Request("https://x/api/search?q=100"))).json();
  assert.ok(byAmount.transactions.length >= 1, "search by amount");

  // Telegram draft containing a task.
  await Set_.setSetting("telegram", { token: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", chatId: 42 });
  await call({ message: { message_id: 9, chat: { id: 42 }, text: "todo: renew passport" } });
  const tdraft = tgCalls.filter((c) => c.method === "sendMessage").at(-1)!;
  assert.match(String(tdraft.body.text), /☑️ <b>Renew passport/);
  const tsave = (tdraft.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0][0];
  await call({ callback_query: { id: "cb9", data: tsave.callback_data, from: { id: 42 }, message: { message_id: 10, chat: { id: 42 }, text: "d" } } });
  assert.ok((await T.listTasks()).find((t) => t.title === "Renew passport"), "Telegram saves the task");
  await call({ message: { message_id: 11, chat: { id: 42 }, text: "/today" } });
  assert.match(String(tgCalls.filter((c) => c.method === "sendMessage").at(-1)!.body.text), /Focus|Today/);

  const ev2 = await sendEveningReview(new Date());
  void ev2;
  assert.match(sent.at(-1)!.html, /Tasks finished/);

  // 12. Phase 3: accounts, transfers, favourites, dues, goals, year, monthly report, SMS.
  const MP = await import("../src/lib/moneyplus");
  const { accounts } = await import("../src/db");
  const { createTransactions, createReminders } = await import("../src/lib/create");
  const [sbi] = await db().insert(accounts).values({ name: "SBI", kind: "bank", openingBalancePaise: 1000000 }).returning();
  const [cash] = await db().insert(accounts).values({ name: "Cash", kind: "cash", openingBalancePaise: 50000 }).returning();
  await createTransactions([
    { type: "expense", amount: 300, category: "Food", date: todayKey, accountId: sbi.id },
    { type: "income", amount: 2000, category: "Salary", date: todayKey, accountId: sbi.id },
    { type: "transfer", amount: 1000, category: "Transfer", date: todayKey, accountId: sbi.id, toAccountId: cash.id },
  ]);
  const accs = await MP.listAccounts();
  assert.equal(accs.find((a) => a.id === sbi.id)!.balancePaise, 1000000 - 30000 + 200000 - 100000, "SBI balance");
  assert.equal(accs.find((a) => a.id === cash.id)!.balancePaise, 50000 + 100000, "cash balance gets transfer");
  const insAfter = await F.insights(todayKey.slice(0, 7));
  assert.ok(!insAfter.byCategory.find((c) => c.category === "Transfer"), "transfers aren't spending");

  const { favourites } = await import("../src/db");
  const [fav] = await db().insert(favourites).values({ label: "Chai ₹20", payload: { type: "expense", amount: 20, category: "Food", note: "Chai", method: "cash" } }).returning();
  const favTx = (await MP.logFavourite(fav.id))!.transaction!;
  assert.equal(favTx!.amountPaise, 2000);
  for (let i = 0; i < 3; i++) await createTransactions([{ type: "expense", amount: 40, category: "Transport", note: "Metro", date: todayKey }]);
  const sug = await MP.suggestFavourites();
  assert.ok(sug.find((x) => x.label.startsWith("Metro")), "frequent entry suggested as favourite");

  const [arunDue] = await MP.createDues([{ person: "Arun", direction: "they_owe", amount: 600, note: "dinner" }]);
  assert.ok(arunDue.reminderId, "collect reminder created");
  const dl = await MP.listDues();
  assert.equal(dl.theyOwe, 60000);
  const txCount = (await F.listAllTransactions()).length;
  await MP.settleDue(arunDue.id, { log: true });
  assert.equal((await F.listAllTransactions()).length, txCount + 1, "settling logs income");
  assert.equal((await MP.listDues()).theyOwe, 0);
  assert.equal(await MP.settleDue(arunDue.id, { log: true }), null, "can't settle twice");

  const { goals } = await import("../src/db");
  const [goal] = await db().insert(goals).values({ name: "Goa", targetPaise: 5000000, deadline: `${Number(todayKey.slice(0, 4)) + 1}-03-01` }).returning();
  await MP.addContribution(goal.id, 5000, null);
  const g = (await MP.listGoals()).find((x) => x.id === goal.id)!;
  assert.equal(g.savedPaise, 500000);
  assert.ok(g.perMonthPaise && g.perMonthPaise > 0, "per-month amount");

  const yr = await MP.yearInsights(Number(todayKey.slice(0, 4)));
  assert.equal(yr.months.length, 12);
  assert.ok(yr.spent > 0);

  const { sendMonthlyReport } = await import("../src/lib/digest");
  await sendMonthlyReport(new Date(new Date().getTime() + 31 * 86400000));
  assert.match(sent.at(-1)!.subject, /📊/);

  const P3 = await import("../src/lib/parse");
  const sms = P3.parseLocally("Rs.450.00 debited from A/c XX1234 on 19-11-26 to VPA swiggy@icici UPI Ref 123456. Avl Bal Rs 12,000");
  assert.equal(sms.transactions[0].amount, 450);
  assert.equal(sms.transactions[0].merchant, "Swiggy");
  // A shared bill is one split (the split records the expense), not an expense + a due.
  const split = P3.parseLocally("Paid 1200 for dinner, Arun owes me 600");
  assert.equal(split.transactions.length, 0);
  assert.equal(split.dues!.length, 0);
  assert.deepEqual(split.splits![0].people, [{ person: "me", value: 600 }, { person: "Arun", value: 600 }]);
  const eq3 = P3.parseLocally("Paid 1200 for dinner with Arun and Riya, split equally").splits![0];
  assert.equal(eq3.method, "equal");
  assert.equal(eq3.people.length, 3);
  const friendPaid = P3.parseLocally("Sneha paid 900 for movie, split with me and Manu").splits![0];
  assert.equal(friendPaid.paidBy, "Sneha");
  assert.equal(P3.parseLocally("split the cab 600 with Arun").splits![0].amount, 600);
  assert.equal(P3.parseLocally("Arun owes me 600").dues![0].person, "Arun");

  // Telegram photo when Gemini is down → friendly error, no crash.
  process.env.GEMINI_API_KEY = "test";
  await Set_.setSetting("telegram", { token: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", chatId: 42 });
  const realFetch2 = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3]));
    if (String(url).includes("getFile")) return new Response(JSON.stringify({ ok: true, result: { file_path: "p.jpg", file_size: 3 } }));
    return realFetch2(url as string, init);
  }) as typeof fetch;
  await call({ message: { message_id: 20, chat: { id: 42 }, photo: [{ file_id: "f1", width: 10, height: 10 }] } });
  globalThis.fetch = realFetch2;
  delete process.env.GEMINI_API_KEY;
  assert.match(String(tgCalls.filter((c) => c.method === "sendMessage").at(-1)!.body.text), /Something went wrong|couldn/i);

  // 13. Phase 4: questions, commands, suggestions.
  const AS = await import("../src/lib/assistant");
  const spendAns = await AS.answerQuestion({ kind: "spend", category: "Food" });
  assert.match(spendAns.text, /You spent ₹/);
  const agendaAns = await AS.answerQuestion({ kind: "agenda" });
  assert.ok(agendaAns.text.length > 0);
  await createReminders([{ title: "Dentist appointment", date: local(60 * 24 * 2).date, time: "10:00", recurrence: "none", interval: 1, priority: "normal" }]);
  const { createReminders: _cr } = await import("../src/lib/create");
  void _cr;
  const findAns = await AS.answerQuestion({ kind: "find", keyword: "dentist" });
  assert.match(findAns.text, /Dentist appointment: .*in 2 days|tomorrow|in 1 days/);
  const cands = await AS.resolveCommand({ action: "reschedule", target: "dentist", date: local(60 * 24 * 5).date, time: "17:00" });
  assert.equal(cands[0].title, "Dentist appointment");
  const moveMsg = await AS.executeCommand({ action: "reschedule", kind: "reminder", id: cands[0].id, date: local(60 * 24 * 5).date, time: "17:00" });
  assert.match(moveMsg, /Moved to/);
  const moved = (await AS.answerQuestion({ kind: "find", keyword: "dentist" })).text;
  assert.match(moved, /5:00 pm|in 5 days|in 4 days/);
  const tcands = await AS.resolveCommand({ action: "complete", target: "guitar" });
  assert.equal(tcands[0].kind, "task");
  await AS.executeCommand({ action: "complete", kind: "task", id: tcands[0].id });
  assert.equal((await AS.resolveCommand({ action: "complete", target: "guitar" })).length, 0, "done task no longer matches");
  const dcands = await AS.resolveCommand({ action: "delete", target: "dentist" });
  await AS.executeCommand({ action: "delete", kind: "reminder", id: dcands[0].id });
  assert.equal((await AS.answerQuestion({ kind: "find", keyword: "dentist" })).text.startsWith("I couldn't"), true);

  // Parse route returns answers/proposals (offline engine).
  const parseRoute = await import("../src/app/api/parse/route");
  const pr = await (await parseRoute.POST(new Request("https://x/api/parse", { method: "POST", body: JSON.stringify({ text: "who owes me money" }) }))).json();
  assert.ok(pr.answer?.text, "answer returned");

  // Suggestions: same bill in 2 months → monthly reminder suggestion.
  const SG = await import("../src/lib/suggestions");
  const m0 = local(0).date;
  const prevMonth = F.shiftMonth(m0.slice(0, 7), -1);
  const prev2 = F.shiftMonth(m0.slice(0, 7), -2);
  await createTransactions([
    { type: "expense", amount: 1450, category: "Bills", note: "KSEB electricity", date: `${prevMonth}-10` },
    { type: "expense", amount: 1300, category: "Bills", note: "KSEB electricity", date: `${prev2}-11` },
  ]);
  const sugg = await SG.getSuggestions();
  const billSug = sugg.find((x) => x.kind === "recurring_bill");
  assert.ok(billSug, "recurring bill spotted");
  await SG.acceptSuggestion(billSug!.key);
  assert.ok(!(await SG.getSuggestions()).find((x) => x.key === billSug!.key), "accepted suggestion disappears");
  const rem = (await AS.answerQuestion({ kind: "find", keyword: "KSEB" })).text;
  assert.match(rem, /Pay KSEB electricity/);

  // Telegram question → answered.
  await call({ message: { message_id: 30, chat: { id: 42 }, text: "who owes me money" } });
  assert.match(String(tgCalls.filter((c) => c.method === "sendMessage").at(-1)!.body.text), /💬/);
  await call({ message: { message_id: 31, chat: { id: 42 }, text: "Delete the KSEB reminder" } });
  const conf = tgCalls.filter((c) => c.method === "sendMessage").at(-1)!;
  assert.match(String(conf.body.text), /Confirm/);
  const doBtn = (conf.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0][0];
  await call({ callback_query: { id: "cbx", data: doBtn.callback_data, from: { id: 42 }, message: { message_id: 32, chat: { id: 42 }, text: "Confirm" } } });
  assert.ok((await AS.answerQuestion({ kind: "find", keyword: "KSEB" })).text.startsWith("I couldn't"), "Telegram-confirmed delete ran");

  // ---------------------------------------------------------------- Phase 5: life
  const L = await import("../src/lib/life");
  const expiry = F.shiftMonth(local(0).date.slice(0, 7), 2) + "-15";
  const doc = await L.saveDocument({ kind: "vehicle_insurance", name: "TEST Activa insurance", expiryDate: expiry, renewalCost: 1800 });
  const [docR] = await db().select().from(reminders).where(eq(reminders.id, doc!.reminderId!));
  assert.equal(docR.title, "Renew TEST Activa insurance");
  assert.deepEqual(docR.leadTimes, [43200, 10080, 1440, 0]);
  const renewed = await L.renewDocument(doc!.id, expiry.replace(/^\d{4}/, (y) => String(Number(y) + 1)), 1750);
  assert.equal(renewed!.reminderId, doc!.reminderId, "same reminder reused on renew");
  const [docR2] = await db().select().from(reminders).where(eq(reminders.id, doc!.reminderId!));
  assert.ok(docR2.dueAt > docR.dueAt, "renewal moved the reminder");

  // People: birthday → yearly reminder, nextDate handles Feb 29.
  assert.match(L.nextDate("02-29", new Date("2027-03-01T00:00:00Z")), /^2028-02-29$/);
  assert.equal(L.nextDate("02-29", new Date("2026-12-01T00:00:00Z")), "2027-02-28");
  const person = await L.savePerson({ name: "TEST Ammu", birthday: "01-05", birthYear: 1998, giftIdeas: "Books" });
  const [bR] = await db().select().from(reminders).where(eq(reminders.id, person!.birthdayReminderId!));
  assert.equal(bR.rrule?.startsWith("FREQ=YEARLY"), true);
  assert.match(bR.notes || "", /Books/);
  const ppl = await L.listPeople();
  assert.ok(ppl[0].daysToBirthday !== null && ppl[0].turning! > 20);
  await L.savePerson({ name: "TEST Ammu", birthday: null }, person!.id);
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, person!.birthdayReminderId!))).length, 0, "birthday reminder removed");

  // Medicines: completing a dose lowers stock; one refill alert at threshold.
  const med = await L.saveMedicine({ name: "TEST Vit D", dose: "1 tab", times: ["21:00", "09:00"], stock: 4, perDose: 1, refillAt: 3 });
  assert.deepEqual(med!.times, ["09:00", "21:00"]);
  assert.equal(med!.reminderIds.length, 2);
  const emailsMed = sent.length;
  await S.completeOccurrence(med!.reminderIds[0], new Date());
  const { medicines } = await import("../src/db");
  let [m1] = await db().select().from(medicines).where(eq(medicines.id, med!.id));
  assert.equal(m1.stock, 3);
  assert.ok(m1.refillAlertSentAt, "refill alert flagged");
  assert.equal(sent.length, emailsMed + 1, "refill email sent once");
  await S.completeOccurrence(med!.reminderIds[1], new Date());
  assert.equal(sent.length, emailsMed + 1, "no second refill email");
  await L.refillMedicine(med!.id, 30);
  [m1] = await db().select().from(medicines).where(eq(medicines.id, med!.id));
  assert.equal(m1.stock, 32);
  assert.equal(m1.refillAlertSentAt, null);
  await L.deleteMedicine(med!.id);

  // Lists: offline parser + addToList creates the list once.
  const pl = parseLocally("add eggs, bread and milk to my shopping list");
  assert.deepEqual(pl.listItems, [{ list: "shopping", items: ["Eggs", "Bread", "Milk"] }]);
  const a1 = await L.addToList("shopping", ["Eggs", "Bread"]);
  const a2 = await L.addToList("Shopping list", ["Milk"]);
  assert.equal(a1.list.id, a2.list.id, "same list reused");
  assert.equal(a1.list.emoji, "🛒");
  const full = await L.getList(a1.list.id);
  assert.equal(full!.items.length, 3);
  await call({ message: { message_id: 40, chat: { id: 42 }, text: "add sunscreen to packing list" } });
  const lmsg = tgCalls.filter((c) => c.method === "sendMessage").at(-1)!;
  assert.match(String(lmsg.body.text), /📝 packing list: sunscreen/i);
  const save = (lmsg.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0][0];
  await call({ callback_query: { id: "cbl", data: save.callback_data, from: { id: 42 }, message: { message_id: 41, chat: { id: 42 }, text: "x" } } });
  assert.ok((await L.allLists()).find((x) => x.name === "Packing" && x.total === 1), "Telegram list add saved");

  // ---------------------------------------------------------------- Phase 6: backup, home layout
  const B = await import("../src/lib/backup");
  const dumpAll = await B.exportAll();
  assert.ok(dumpAll.data.documents.length >= 1 && dumpAll.data.lists.length >= 2, "backup includes life data");
  assert.ok(!("settings" in dumpAll.data) && !("pushSubscriptions" in dumpAll.data), "secrets left out");
  await B.sendBackup();
  const bmail = sent.at(-1)!;
  assert.match(bmail.subject, /backup/);
  assert.deepEqual(bmail.attachments?.map((a) => a.filename.replace(/\d{4}-\d{2}-\d{2}/, "D")), ["remindo-backup-D.json", "remindo-transactions-D.csv"]);
  process.env.CRON_SECRET = "test-cron";
  const weeklyCron = await import("../src/app/api/cron/weekly/route");
  const wk = await (await weeklyCron.GET(new Request("https://x/api/cron/weekly", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }))).json();
  assert.ok(wk.backup && wk.preview, "weekly cron runs preview + backup");
  const HL = await import("../src/app/api/home-layout/route");
  await HL.PUT(new Request("https://x", { method: "PUT", body: JSON.stringify({ widgets: [{ id: "spending", hidden: false }, { id: "summary", hidden: true }] }) }));
  const { getSetting } = await import("../src/lib/settings");
  assert.equal((await getSetting<{ id: string }[]>("homeWidgets"))![0].id, "spending");
  const { mergeLayout } = await import("../src/components/app/HomeWidgets");
  const merged = mergeLayout([{ id: "spending", hidden: false }, { id: "gone", hidden: false }]);
  assert.equal(merged[0].id, "spending");
  assert.ok(!merged.some((w) => w.id === "gone") && merged.some((w) => w.id === "life"), "unknown dropped, new widgets appended");

  // Snooze "until" a date/time, not a fixed 60 minutes.
  const A2 = await import("../src/lib/assistant");
  const snAt = new Date("2026-11-20T08:15:00Z"); // 1:45pm IST
  assert.equal(A2.snoozeMinutes({ date: "2026-11-21", time: "10:00" }, snAt), 20 * 60 + 15);
  assert.equal(A2.snoozeMinutes({ time: "10:00" }, snAt), 20 * 60 + 15, "past time today → tomorrow");
  assert.equal(A2.snoozeMinutes({ minutes: 15 }, snAt), 15);

  // Your own categories: add, rename (entries/budgets/favourites follow), hide built-in, delete → Other.
  const CAT = await import("../src/lib/categories");
  await CAT.addCategory({ name: "pet care", emoji: "🐶", type: "expense" });
  await assert.rejects(() => CAT.addCategory({ name: "Pet Care", emoji: "🐶", type: "expense" }), /already exists/);
  let cats = await CAT.getCategories();
  assert.ok(cats.expense.includes("Pet care") && cats.expense.at(-1) === "Other", "custom added before Other");
  const { createTransactions: ct2 } = await import("../src/lib/create");
  await ct2([{ type: "expense", amount: 800, category: "Pet care", note: "Dog food", date: local(0).date }]);
  const { budgets: bT, favourites: fT } = await import("../src/db");
  await db().insert(bT).values({ category: "Pet care", amountPaise: 300000 });
  await db().insert(fT).values({ label: "Dog food", payload: { type: "expense", amount: 800, category: "Pet care" } });
  await CAT.updateCategory("Pet care", { name: "Pets", emoji: "🐾" });
  assert.equal((await db().select().from(transactions).where(eq(transactions.note, "Dog food")))[0].category, "Pets");
  assert.equal((await db().select().from(bT).where(eq(bT.category, "Pets"))).length, 1);
  assert.equal(((await db().select().from(fT).where(eq(fT.label, "Dog food")))[0].payload as { category: string }).category, "Pets");
  assert.match(await CAT.categoryHint(), /Pets/);
  await CAT.setHidden("Fuel", true);
  cats = await CAT.getCategories();
  assert.ok(!cats.expense.includes("Fuel") && cats.hidden.includes("Fuel"));
  await assert.rejects(() => CAT.setHidden("Other", true));
  await CAT.addCategory({ name: "Fuel", emoji: "⛽", type: "expense" }); // re-adding a hidden built-in shows it again
  assert.ok((await CAT.getCategories()).expense.includes("Fuel"));
  await CAT.deleteCategory("Pets");
  assert.equal((await db().select().from(transactions).where(eq(transactions.note, "Dog food")))[0].category, "Other");
  assert.equal((await db().select().from(bT).where(eq(bT.category, "Pets"))).length, 0);

  // ---------------------------------------------------------------- QA round 1 fixes
  // Notes stay notes when their text is saved.
  const LR = await import("../src/app/api/lists/[id]/route");
  const { lists: listsT } = await import("../src/db");
  const [note] = await db().insert(listsT).values({ name: "QA note", kind: "note" }).returning();
  await LR.PATCH(new Request("https://x", { method: "PATCH", body: JSON.stringify({ body: "hello" }) }), { params: Promise.resolve({ id: note.id }) });
  const [note2] = await db().select().from(listsT).where(eq(listsT.id, note.id));
  assert.equal(note2.kind, "note");
  assert.equal(note2.body, "hello");

  // Categories are cleaned up on save.
  await CAT.addCategory({ name: "Football", emoji: "⚽", type: "expense" });
  assert.equal(await CAT.normalizeCategory("expenses: Football", "expense"), "Football");
  assert.equal(await CAT.normalizeCategory("fuel", "expense"), "Fuel");
  assert.equal(await CAT.normalizeCategory("Made up", "expense"), "Other");
  const [qaTx] = await ct2([{ type: "expense", amount: 10, category: "expenses: Fuel", note: "QA petrol", date: local(0).date }]);
  assert.equal(qaTx.category, "Fuel");
  assert.match(await CAT.categoryHint(), /"Football"/);

  // A due from Ask (remindOn null) still gets its follow-up reminder; deleting the due removes it.
  const MP2 = await import("../src/lib/moneyplus");
  const [qaDue] = await MP2.createDues([{ person: "QA Riya", direction: "they_owe", amount: 250, note: "movie", remindOn: null }]);
  assert.ok(qaDue.reminderId, "reminder created for Ask dues");
  // "Riya paid me back" → settle_due → closes the due and logs a linked Refund.
  const back = parseLocally("QA Riya paid me back the 250");
  assert.equal(back.commands?.[0]?.action, "settle_due");
  const dueCands = await A2.resolveCommand({ action: "settle_due", target: "QA Riya" });
  assert.equal(dueCands.length, 1);
  assert.equal(dueCands[0].kind, "due");
  assert.match(await A2.executeCommand({ action: "settle_due", kind: "due", id: dueCands[0].id }), /paid you back/);
  const { dues: duesT } = await import("../src/db");
  const [settled] = await db().select().from(duesT).where(eq(duesT.id, qaDue.id));
  assert.ok(settled.settledAt && settled.transactionId, "settled and linked to its refund");
  const [qaDue2] = await MP2.createDues([{ person: "QA Sam", direction: "they_owe", amount: 100 }]);
  const DR = await import("../src/app/api/dues/[id]/route");
  await DR.DELETE(new Request("https://x"), { params: Promise.resolve({ id: qaDue2.id }) });
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, qaDue2.reminderId!))).length, 0, "due's reminder removed");

  // Commands only offer the best match.
  await createReminders([
    { title: "QA call plumber", date: local(60 * 24 * 3).date, time: "18:00", recurrence: "none", interval: 1, priority: "normal", category: "home" },
    { title: "QA pay electricity bill", date: local(60 * 24 * 4).date, time: "09:00", recurrence: "monthly", interval: 1, priority: "normal", category: "bills" },
  ]);
  const mv = await A2.resolveCommand({ action: "reschedule", target: "QA call plumber", date: local(60 * 24 * 5).date, time: "19:00" });
  assert.deepEqual(mv.map((c) => c.title), ["QA call plumber"]);

  // Real dates only.
  const { isoDay } = await import("../src/lib/day");
  assert.equal(isoDay().safeParse("2026-02-30").success, false);
  assert.equal(isoDay().safeParse("2028-02-29").success, true);
  assert.equal(L.personInputSchema.safeParse({ name: "QA X", birthday: "02-31" }).success, false);
  assert.equal(L.personInputSchema.safeParse({ name: "QA X", birthday: "02-29" }).success, true);

  // Medicine added after its dose time starts tomorrow.
  const { fmtLocal } = await import("../src/lib/time");
  const lateMed = await L.saveMedicine({ name: "QA late", times: ["09:00"], perDose: 1, refillAt: 0 }, undefined, new Date("2026-11-20T14:00:00Z")); // 7:30pm IST
  const [lateR] = await db().select().from(reminders).where(eq(reminders.id, lateMed!.reminderIds[0]));
  assert.equal(fmtLocal(lateR.dueAt, "yyyy-MM-dd HH:mm"), "2026-11-21 09:00");
  await L.deleteMedicine(lateMed!.id);

  // ---------------------------------------------------------------- QA round 2
  const { restoreNames } = await import("../src/lib/parse");
  assert.equal(restoreNames({ dues: [{ person: "Riya" }] }, "TEST Riya owes me 250").dues[0].person, "TEST Riya");
  assert.equal(restoreNames({ dues: [{ person: "Arun" }] }, "Paid 1200 for dinner, Arun owes 600").dues[0].person, "Arun");
  // Deleting a goal removes it for good (and from search).
  const GR = await import("../src/app/api/goals/[id]/route");
  const { goals: goalsT } = await import("../src/db");
  const [qaGoal] = await db().insert(goalsT).values({ name: "QA trip", targetPaise: 100000 }).returning();
  await GR.DELETE(new Request("https://x"), { params: Promise.resolve({ id: qaGoal.id }) });
  assert.equal((await db().select().from(goalsT).where(eq(goalsT.id, qaGoal.id))).length, 0);
  // Bad due ids → 404, not 500.
  assert.equal((await DR.DELETE(new Request("https://x"), { params: Promise.resolve({ id: "undefined" }) })).status, 404);

  // Evening review: a reminder for tomorrow ticked off today is listed under "Done today", not under Tomorrow.
  const DG = await import("../src/lib/digest");
  const [early] = await createReminders([
    { title: "QA collect from Devi", date: local(60 * 24).date, time: "19:00", recurrence: "none", interval: 1, priority: "normal", category: "money" },
  ]);
  const [earlyR] = await db().select().from(reminders).where(eq(reminders.id, early.id));
  await S.completeOccurrence(early.id, earlyR.dueAt);
  await DG.sendEveningReview();
  const evMail = sent.at(-1)!;
  const tomorrowPart = evMail.html.split("Tomorrow ·")[1] || "";
  const donePart = evMail.html.split("Done today ·")[1]?.split("Tomorrow ·")[0] || "";
  assert.ok(donePart.includes("QA collect from Devi"), "listed as done today");
  assert.ok(!tomorrowPart.split("Money today")[0].includes("QA collect from Devi"), "not listed for tomorrow");
  assert.ok(!/Done today · [1-9][\s\S]*Nothing ticked off today/.test(evMail.html), "count and list agree");

  // ---------------------------------------------------------------- Security
  process.env.APP_PASSCODE = "correct horse battery";
  const LG = await import("../src/app/api/auth/login/route");
  const loginReq = (pass: string, ip = "1.2.3.4") =>
    new Request("https://x/api/auth/login", { method: "POST", headers: { "x-forwarded-for": ip }, body: JSON.stringify({ passcode: pass }) });
  for (let i = 0; i < 5; i++) assert.equal((await LG.POST(loginReq("wrong" + i))).status, 401);
  const blocked = await LG.POST(loginReq("correct horse battery"));
  assert.equal(blocked.status, 429, "6th try from the same address is blocked, even with the right passcode");
  assert.ok(sent.at(-1)!.subject.includes("wrong passcodes"), "owner alerted");
  const okOther = await LG.POST(loginReq("correct horse battery", "5.6.7.8"));
  assert.equal(okOther.status, 200, "another address can still sign in");
  assert.equal((await LG.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ passcode: { $ne: 1 } }) }))).status, 401, "non-string passcode rejected");
  // Sessions: sign out all devices invalidates existing tokens.
  const AU = await import("../src/lib/auth");
  const tok = await AU.createSession();
  assert.equal(await AU.isValidSession(tok), true);
  await AU.bumpEpoch();
  assert.equal(await AU.isValidSession(tok), false, "old session rejected after sign-out-all");
  assert.equal(await AU.isValidSession(await AU.createSession()), true);
  assert.equal(await AU.isValidSession(await AU.signToken({ did: "x", act: "done" }, "1d")), false, "action tokens can't be used as sessions");

  // ---------------------------------------------------------------- Done in one place → updated everywhere
  const [syncR] = await createReminders([
    { title: "QA sync bill", date: local(60 * 24).date, time: "10:00", recurrence: "none", interval: 1, priority: "high", category: "bills" }, // high: not held by quiet hours
  ]);
  const [syncRow] = await db().select().from(reminders).where(eq(reminders.id, syncR.id));
  const [syncDl] = await db()
    .select()
    .from(deliveries)
    .where(and(eq(deliveries.reminderId, syncR.id), eq(deliveries.occurrenceAt, syncRow.dueAt), eq(deliveries.leadMinutes, 0)));
  // Sending stores the Telegram message so it can be updated later.
  await S.sendDelivery(syncDl.id);
  const [syncDlSent] = await db().select().from(deliveries).where(eq(deliveries.id, syncDl.id));
  assert.equal(syncDlSent.tgChatId, 42);
  assert.ok(syncDlSent.tgMessageId);
  // Done in the app → the Telegram alert loses its buttons and says so.
  const tgN = tgCalls.length;
  await S.completeOccurrence(syncR.id, syncRow.dueAt, "app");
  const syncEdit = tgCalls.slice(tgN).find((c) => c.method === "editMessageText");
  assert.ok(syncEdit && String(syncEdit.body.text).includes("Done in Remindo"), "telegram message updated");
  const syncKb = (syncEdit!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat();
  assert.equal(syncKb.length, 1, "Done/Snooze buttons removed");
  assert.match(syncKb[0].callback_data, /^u:/, "only an Undo button is left");
  // Undo in the app → buttons come back.
  const tgN2 = tgCalls.length;
  await S.uncompleteOccurrence(syncR.id, syncRow.dueAt);
  const restore = tgCalls.slice(tgN2).find((c) => c.method === "editMessageText");
  assert.ok((restore!.body.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length > 0, "buttons restored");
  // Done from email twice → second time says "Already done" (no double handling).
  const { performAction } = await import("../src/lib/actions");
  assert.equal((await performAction(syncDl.id, "done", "email")).title, "Marked as done");
  const lastEdit = tgCalls.filter((c) => c.method === "editMessageText").at(-1)!;
  assert.match(String(lastEdit.body.text), /Done from email/);
  assert.equal((await performAction(syncDl.id, "done", "telegram")).title, "Already done");

  // Widget key: created on demand, checked in constant time, reset invalidates the old one.
  const WK = await import("../src/lib/widget");
  assert.equal(await WK.checkWidgetKey("anything"), false, "no key yet → nothing works");
  const wk1 = await WK.getWidgetKey();
  assert.equal(await WK.checkWidgetKey(wk1), true);
  assert.equal(await WK.checkWidgetKey(null), false);
  const wk2 = await WK.resetWidgetKey();
  assert.equal(await WK.checkWidgetKey(wk1), false, "old link stops working after reset");
  assert.equal(await WK.checkWidgetKey(wk2), true);
  // ---------------------------------------------------------------- Round 5
  // Expense → monthly bill reminder (same day next month, month-end safe), no duplicates.
  const [billTx] = await ct2([{ type: "expense", amount: 649, category: "Subscriptions", note: "Netflix", date: "2026-01-31" }]);
  const RM = await import("../src/app/api/transactions/[id]/remind/route");
  const rm1 = await (await RM.POST(new Request("https://x", { method: "POST" }), { params: Promise.resolve({ id: billTx.id }) })).json();
  assert.equal(rm1.existed, false);
  assert.equal(rm1.reminder.title, "Netflix");
  assert.equal(rm1.reminder.amountPaise, 64900);
  assert.match(rm1.reminder.rrule, /FREQ=MONTHLY.*BYMONTHDAY=28,29,30,31;BYSETPOS=-1/);
  const rm2 = await (await RM.POST(new Request("https://x", { method: "POST" }), { params: Promise.resolve({ id: billTx.id }) })).json();
  assert.equal(rm2.existed, true, "second tap doesn't duplicate");
  const { describeRrule } = await import("../src/lib/recurrence");
  assert.equal(describeRrule(rm1.reminder.rrule), "every month on the 31st (or the last day)");

  // Morning digest money tips: budget left per day + weekend average.
  const { moneyTips } = await import("../src/lib/finance");
  const fri = new Date("2026-03-13T02:00:00Z"); // Friday 7:30am IST
  await ct2([
    { type: "expense", amount: 1000, category: "Food", note: "QA wk1", date: "2026-02-28" },
    { type: "expense", amount: 500, category: "Food", note: "QA wk1b", date: "2026-03-01" },
    { type: "expense", amount: 900, category: "Food", note: "QA wk2", date: "2026-03-07" },
    { type: "expense", amount: 300, category: "Food", note: "QA mid", date: "2026-03-10" },
  ]);
  const { budgets: bT2 } = await import("../src/db");
  await db().delete(bT2);
  await db().insert(bT2).values({ category: "__total__", amountPaise: 2000000 });
  const tips = await moneyTips(fri);
  assert.ok(tips.some((t) => /budget left · about ₹[\d,]+\/day for the next 19 days/.test(t)), "budget left per day: " + tips.join(" | "));
  assert.ok(tips.some((t) => /usually spend about ₹[\d,]+ on a weekend \(last \d+ weekends\)/.test(t)), "weekend average: " + tips.join(" | "));
  await db().delete(bT2);

  // Place reminders: parse, save, fire once (Telegram copy), one-time ones switch off.
  const placeParse = parseLocally("Remind me to submit the form when I reach office");
  assert.deepEqual(placeParse.placeReminders, [{ text: "Submit the form", place: "Office", on: "arrive", repeat: false }]);
  const PL = await import("../src/lib/places");
  await PL.savePlace({ name: "office", lat: 8.5241, lng: 76.9366, radius: 150 });
  const [qaPr] = await PL.addPlaceReminders(placeParse.placeReminders!);
  assert.equal(PL.placeFor(qaPr, await PL.listPlaces())?.name, "Office");
  const tgBeforePlace = tgCalls.length;
  const fired = await PL.firePlaceReminder(qaPr.id);
  assert.equal(fired!.active, false, "one-time reminder switched off");
  assert.ok(tgCalls.slice(tgBeforePlace).some((c) => String(c.body.text).includes("Submit the form")), "telegram copy sent");
  assert.equal(await PL.firePlaceReminder(qaPr.id), null, "doesn't fire again");
  assert.ok(Math.abs(PL.distanceM({ lat: 8.5241, lng: 76.9366 }, { lat: 8.5251, lng: 76.9366 }) - 111) < 2, "distance maths");

  // ---------------------------------------------------------------- Split bills
  const SP = await import("../src/lib/splits");
  const { dues } = await import("../src/db");
  const MPs = await import("../src/lib/moneyplus");
  // Share maths.
  assert.deepEqual(SP.computeShares(100000, "equal", [{ person: "me", value: 0 }, { person: "Arun", value: 0 }, { person: "Riya", value: 0 }]).map((x) => x.sharePaise), [33334, 33333, 33333]);
  assert.deepEqual(SP.computeShares(120000, "percent", [{ person: "me", value: 40 }, { person: "Arun", value: 30 }, { person: "Riya", value: 30 }]).map((x) => x.sharePaise), [48000, 36000, 36000]);
  assert.deepEqual(SP.computeShares(90000, "shares", [{ person: "me", value: 1 }, { person: "Arun", value: 2 }]).map((x) => x.sharePaise), [30000, 60000]);
  assert.throws(() => SP.computeShares(120000, "amount", [{ person: "me", value: 500 }, { person: "Arun", value: 600 }]), /₹100 left to assign/);
  assert.throws(() => SP.computeShares(120000, "percent", [{ person: "me", value: 50 }, { person: "Arun", value: 40 }]), /90%/);
  assert.throws(() => SP.computeShares(1000, "equal", [{ person: "Arun", value: 0 }, { person: "arun", value: 0 }]), /twice/);

  // You paid ₹1,200, split equally with Arun and Riya.
  const sp1 = (await SP.createSplit({ title: "QA Dinner", amount: 1200, category: "Food", date: local(0).date, paidBy: "me", method: "equal", people: [{ person: "me" }, { person: "arun" }, { person: "Riya" }] }))!;
  assert.equal(sp1.myPaise, 40000);
  assert.equal(sp1.owedPaise, 80000);
  const [sp1Tx] = await db().select().from(transactions).where(eq(transactions.id, sp1.transactionId!));
  assert.equal(sp1Tx.amountPaise, 120000, "full bill counts as your expense");
  assert.deepEqual(sp1.dues.map((d) => [d.person, d.direction, d.amountPaise]), [["Arun", "they_owe", 40000], ["Riya", "they_owe", 40000]]);
  const [sp1R] = await db().select().from(reminders).where(eq(reminders.id, sp1.reminderId!));
  assert.match(sp1R.title, /Collect ₹400 from Arun, ₹400 from Riya/);
  // Arun pays back → income Refund; undo removes it.
  const spArunDue = sp1.dues.find((d) => d.person === "Arun")!;
  await MPs.settleDue(spArunDue.id, { log: true });
  const sp1v = (await SP.getSplit(sp1.id))!;
  assert.equal(sp1v.backPaise, 40000);
  const arunSettled = sp1v.dues.find((d) => d.person === "Arun")!;
  const [refund] = await db().select().from(transactions).where(eq(transactions.id, arunSettled.transactionId!));
  assert.equal(refund.type, "income");
  assert.equal(refund.category, "Refund");
  assert.match(refund.note!, /Arun paid back · QA Dinner/);
  await MPs.unsettleDue(spArunDue.id);
  assert.equal((await db().select().from(transactions).where(eq(transactions.id, refund.id))).length, 0, "undo removes the payback");
  // Settle up with everyone → follow-up reminder closes.
  await MPs.settlePerson("arun");
  await MPs.settlePerson("Riya");
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, sp1.reminderId!)))[0].status, "archived", "reminder closes when all paid");
  // Edit: change to amounts; settled people stay ticked and their payback follows.
  const sp1e = (await SP.updateSplit(sp1.id, { title: "QA Dinner", amount: 1200, category: "Food", date: local(0).date, paidBy: "me", method: "amount", people: [{ person: "me", value: 600 }, { person: "Arun", value: 300 }, { person: "Riya", value: 300 }] }))!;
  assert.equal(sp1e.myPaise, 60000);
  const arunAfter = sp1e.dues.find((d) => d.person === "Arun")!;
  assert.ok(arunAfter.settledAt);
  assert.equal((await db().select().from(transactions).where(eq(transactions.id, arunAfter.transactionId!)))[0].amountPaise, 30000);

  // A friend paid: your share is the expense; ticking it paid doesn't add another.
  const sp2 = (await SP.createSplit({ title: "QA Groceries", amount: 500, category: "Groceries", date: local(0).date, paidBy: "Sneha", method: "equal", people: [{ person: "me" }, { person: "Sneha" }] }))!;
  const [sp2Tx] = await db().select().from(transactions).where(eq(transactions.id, sp2.transactionId!));
  assert.equal(sp2Tx.amountPaise, 25000);
  assert.match(sp2Tx.note!, /Sneha paid/);
  assert.deepEqual(sp2.dues.map((d) => [d.person, d.direction, d.amountPaise]), [["Sneha", "i_owe", 25000]]);
  const spTxCount = (await db().select().from(transactions)).length;
  await MPs.settleDue(sp2.dues[0].id, { log: true });
  assert.equal((await db().select().from(transactions)).length, spTxCount, "no second expense when you pay your share");
  await assert.rejects(() => SP.createSplit({ title: "x", amount: 100, date: local(0).date, paidBy: "Sneha", people: [{ person: "Arun" }, { person: "Sneha" }] }), /not in this split/);

  // Splitting an expense you already logged.
  const [oldTx] = await ct2([{ type: "expense", amount: 900, category: "Transport", note: "QA cab", date: local(0).date }]);
  const sp3 = (await SP.createSplit({ title: "QA cab", amount: 900, category: "Transport", date: local(0).date, people: [{ person: "me" }, { person: "Manu" }], transactionId: oldTx.id }))!;
  assert.equal(sp3.transactionId, oldTx.id, "no new expense");
  // Overview + delete (keeps the expense unless asked).
  const ov = await SP.splitsOverview();
  assert.ok(ov.people.some((p) => p.person === "Manu" && p.theyOwe === 45000));
  await SP.deleteSplit(sp3.id);
  assert.equal((await db().select().from(transactions).where(eq(transactions.id, oldTx.id))).length, 1, "expense kept");
  assert.equal((await db().select().from(dues).where(eq(dues.splitId, sp3.id))).length, 0);
  await SP.deleteSplit(sp2.id);
  assert.equal((await db().select().from(transactions).where(eq(transactions.id, sp2.transactionId!))).length, 0, "friend-paid share expense removed");

  // Settling a plain due archives its reminder (fixes old 'Collect…' showing in today's list).
  const [plain] = await MPs.createDues([{ person: "QA Hiba", direction: "they_owe", amount: 330 }]);
  await MPs.settleDue(plain.id, { log: true });
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, plain.reminderId!)))[0].status, "archived");

  // ---------------------------------------------------------------- Undo everywhere
  {
  const U = await import("../src/lib/undo");
  const { activity, completions, medicines, listItems, lists, goals, goalContributions, settings, tasks } = await import("../src/db");
  const lastAct = async () => (await U.listActivity(1))[0];

  // Done → undo (and a medicine dose puts the tablet back).
  const LF = await import("../src/lib/life");
  const med = (await LF.saveMedicine({ name: "QA Undo Pill", times: ["08:00"], stock: 10, perDose: 1, refillAt: 2 }))!;
  const medR = med.reminderIds[0];
  const [medRow] = await db().select().from(reminders).where(eq(reminders.id, medR));
  const { undoId: doseUndo } = await U.track(() => S.completeOccurrence(medR, medRow.dueAt));
  assert.ok(doseUndo, "done is recorded");
  assert.equal((await db().select().from(medicines).where(eq(medicines.id, med.id)))[0].stock, 9);
  assert.equal((await lastAct()).title, "Done · 💊 QA Undo Pill");
  assert.equal((await U.undoActivity(doseUndo!)).ok, true);
  assert.equal((await db().select().from(medicines).where(eq(medicines.id, med.id)))[0].stock, 10, "tablet back");
  assert.equal((await db().select().from(completions).where(eq(completions.reminderId, medR))).length, 0, "not done any more");
  assert.equal((await U.undoActivity(doseUndo!)).title, "Already undone", "can't undo twice");
  // Un-ticking in the app closes the history entry too.
  const { undoId: d2 } = await U.track(() => S.completeOccurrence(medR, medRow.dueAt));
  await S.uncompleteOccurrence(medR, medRow.dueAt);
  assert.ok((await db().select().from(activity).where(eq(activity.id, d2!)))[0].undoneAt, "manual untick marks entry undone");

  // Delete a reminder → undo brings it back with its history.
  const [delR] = await createReminders([{ title: "QA undo delete", date: local(60 * 24).date, time: "09:00", recurrence: "none", interval: 1, priority: "normal" }]);
  await db().insert(completions).values({ reminderId: delR.id, occurrenceAt: new Date(Date.now() - 864e5) });
  const RR = await import("../src/app/api/reminders/[id]/route");
  const delRes = await RR.DELETE(new Request("https://x", { method: "DELETE" }), { params: Promise.resolve({ id: delR.id }) });
  const delUndo = delRes.headers.get("x-undo-id");
  assert.ok(delUndo, "route sends x-undo-id");
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, delR.id))).length, 0);
  await U.undoActivity(delUndo!);
  const [back] = await db().select().from(reminders).where(eq(reminders.id, delR.id));
  assert.equal(back.title, "QA undo delete", "reminder restored");
  assert.ok(back.version > delR.version, "version bumped so alerts are re-planned");
  assert.equal((await db().select().from(completions).where(eq(completions.reminderId, delR.id))).length, 1, "history restored");
  assert.ok((await db().select().from(deliveries).where(eq(deliveries.reminderId, delR.id))).length > 0, "alerts planned again");

  // Edit a reminder → undo puts the old title/time back.
  const editRes = await RR.PATCH(
    new Request("https://x", { method: "PATCH", body: JSON.stringify({ title: "QA renamed", date: local(60 * 24).date, time: "11:00", recurrence: "none", interval: 1, priority: "normal" }) }),
    { params: Promise.resolve({ id: delR.id }) },
  );
  await U.undoActivity(editRes.headers.get("x-undo-id")!);
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, delR.id)))[0].title, "QA undo delete", "edit undone");

  // Settle a due → undo: open again, refund entry gone, reminder back.
  const [uDue] = await MPs.createDues([{ person: "QA Undo Riya", direction: "they_owe", amount: 400 }]);
  const txBefore = (await db().select().from(transactions)).length;
  const { undoId: settleUndo } = await U.track(() => MPs.settleDue(uDue.id, { log: true }));
  assert.equal((await db().select().from(transactions)).length, txBefore + 1, "refund logged");
  assert.equal((await lastAct()).title, "QA Undo Riya paid you back ₹400");
  await U.undoActivity(settleUndo!);
  const [dueBack] = await db().select().from(dues).where(eq(dues.id, uDue.id));
  assert.equal(dueBack.settledAt, null, "due open again");
  assert.equal((await db().select().from(transactions)).length, txBefore, "refund removed");
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, uDue.reminderId!)))[0].status, "active", "collect reminder back");

  // Settle up with someone = one entry; undo reopens every due.
  await MPs.createDues([{ person: "QA Undo Sam", direction: "they_owe", amount: 100 }, { person: "QA Undo Sam", direction: "they_owe", amount: 200 }]);
  const actBefore = (await db().select().from(activity)).length;
  const { undoId: allUndo } = await U.track(() => MPs.settlePerson("QA Undo Sam"));
  assert.equal((await db().select().from(activity)).length, actBefore + 1, "one history entry");
  assert.equal((await lastAct()).title, "Settled up with QA Undo Sam");
  await U.undoActivity(allUndo!);
  assert.equal((await db().select().from(dues).where(eq(dues.person, "QA Undo Sam"))).filter((d) => d.settledAt).length, 0, "both reopened");

  // Task done → undo; delete → undo.
  const TK = await import("../src/lib/tasks");
  const [uTask] = await TK.createTasks([{ title: "QA undo task", priority: "normal", focus: false }]);
  const { undoId: tUndo } = await U.track(() => TK.updateTask(uTask.id, { done: true }));
  await U.undoActivity(tUndo!);
  assert.equal((await db().select().from(tasks).where(eq(tasks.id, uTask.id)))[0].done, false);
  const { undoId: tDel } = await U.track(() => TK.deleteTask(uTask.id));
  await U.undoActivity(tDel!);
  assert.equal((await db().select().from(tasks).where(eq(tasks.id, uTask.id))).length, 1, "task back");

  // Expense added by mistake → undo removes it; edit → undo.
  const { value: [uTx], undoId: addUndo } = await U.track(() => ct2([{ type: "expense", amount: 999, category: "Food", note: "QA oops", date: local(0).date }]));
  await U.undoActivity(addUndo!);
  assert.equal((await db().select().from(transactions).where(eq(transactions.id, uTx.id))).length, 0, "added expense removed");

  // Delete a list → undo brings the items back.
  const { value: added } = await U.track(() => LF.addToList("QA undo shopping", ["eggs", "milk"]));
  const LR2 = await import("../src/app/api/lists/[id]/route");
  const ldel = await LR2.DELETE(new Request("https://x", { method: "DELETE" }), { params: Promise.resolve({ id: added.list.id }) });
  assert.equal((await db().select().from(lists).where(eq(lists.id, added.list.id))).length, 0);
  await U.undoActivity(ldel.headers.get("x-undo-id")!);
  assert.equal((await db().select().from(listItems).where(eq(listItems.listId, added.list.id))).length, 2, "list and items back");

  // Goal deleted with its savings → undo.
  const { value: g } = await U.track(async () => (await db().insert(goals).values({ name: "QA goal", targetPaise: 100000 }).returning())[0]);
  await MPs.addContribution(g.id, 500, null);
  const GR = await import("../src/app/api/goals/[id]/route");
  const gdel = await GR.DELETE(new Request("https://x", { method: "DELETE" }), { params: Promise.resolve({ id: g.id }) });
  await U.undoActivity(gdel.headers.get("x-undo-id")!);
  assert.equal((await db().select().from(goalContributions).where(eq(goalContributions.goalId, g.id))).length, 1, "goal savings back");

  // Split deleted → undo restores split, dues and expense.
  const usp = (await SP.createSplit({ title: "QA undo dinner", amount: 600, date: local(0).date, people: [{ person: "me" }, { person: "QA Undo Arun" }] }))!;
  const { undoId: spDel } = await U.track(() => SP.deleteSplit(usp.id, { deleteExpense: true }));
  await U.undoActivity(spDel!);
  assert.equal((await db().select().from(dues).where(eq(dues.splitId, usp.id))).length, 1, "split dues back");
  assert.equal((await db().select().from(transactions).where(eq(transactions.id, usp.transactionId!))).length, 1, "split expense back");

  // Places live in settings: done → undo.
  const PL = await import("../src/lib/places");
  const [pr] = await PL.addPlaceReminders([{ text: "QA undo parcel", place: "office", on: "arrive", repeat: false }]);
  const { undoId: prUndo } = await U.track(() => PL.updatePlaceReminder(pr.id, { active: false }));
  await U.undoActivity(prUndo!);
  assert.equal((await PL.listPlaceReminders()).find((x) => x.id === pr.id)!.active, true, "place reminder back on");
  void settings;

  // Budgets and categories (settings + moved entries) → undo.
  const FI = await import("../src/lib/finance");
  const budgetsBefore = await FI.getBudgets();
  const BR = await import("../src/app/api/budgets/route");
  const bres = await BR.PUT(new Request("https://x", { method: "PUT", body: JSON.stringify({ budgets: { Food: 1 } }) }));
  await U.undoActivity(bres.headers.get("x-undo-id")!);
  assert.deepEqual(await FI.getBudgets(), budgetsBefore, "budgets back");
  const CT = await import("../src/lib/categories");
  await CT.addCategory({ name: "QA Undo Cat", emoji: "🧪", type: "expense" } as never);
  const [catTx] = await ct2([{ type: "expense", amount: 10, category: "QA Undo Cat", note: "QA cat tx", date: local(0).date }]);
  const { undoId: catUndo } = await U.track(() => CT.deleteCategory("QA Undo Cat"));
  assert.equal((await db().select().from(transactions).where(eq(transactions.id, catTx.id)))[0].category, "Other");
  await U.undoActivity(catUndo!);
  assert.equal((await db().select().from(transactions).where(eq(transactions.id, catTx.id)))[0].category, "QA Undo Cat", "entries moved back");
  assert.ok((await CT.getCategories()).expense.includes("QA Undo Cat"), "category back");

  // Telegram: Undo button on a done alert, and /undo.
  const [tgR] = await createReminders([{ title: "QA tg undo", date: local(60 * 24).date, time: "10:00", recurrence: "none", interval: 1, priority: "high", category: "bills" }]);
  const [tgRow] = await db().select().from(reminders).where(eq(reminders.id, tgR.id));
  const [tgDl] = await db().select().from(deliveries).where(and(eq(deliveries.reminderId, tgR.id), eq(deliveries.occurrenceAt, tgRow.dueAt), eq(deliveries.leadMinutes, 0)));
  await S.sendDelivery(tgDl.id);
  await call({ callback_query: { id: "cbU1", data: `a:done:${tgDl.id}`, from: { id: 42 }, message: { message_id: 70, chat: { id: 42 }, text: "QA tg undo" } } });
  const tgEdit = tgCalls.filter((c) => c.method === "editMessageText").at(-1)!;
  const undoBtn = (tgEdit.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat().find((b) => b.callback_data.startsWith("u:"));
  assert.ok(undoBtn, "Telegram shows Undo after Done");
  await call({ callback_query: { id: "cbU2", data: undoBtn!.callback_data, from: { id: 42 }, message: { message_id: 70, chat: { id: 42 }, text: "QA tg undo" } } });
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, tgR.id)))[0].status, "active", "Telegram Undo reopens it");
  await S.completeOccurrence(tgR.id, tgRow.dueAt);
  await call({ message: { message_id: 71, chat: { id: 42 }, text: "/undo" } });
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, tgR.id)))[0].status, "active", "/undo undoes the last change");

  // Email: the result page has an Undo button that works.
  const [emR] = await createReminders([{ title: "QA email undo", date: local(60 * 24).date, time: "10:00", recurrence: "none", interval: 1, priority: "high" }]);
  const [emRow] = await db().select().from(reminders).where(eq(reminders.id, emR.id));
  const [emDl] = await db().select().from(deliveries).where(and(eq(deliveries.reminderId, emR.id), eq(deliveries.occurrenceAt, emRow.dueAt), eq(deliveries.leadMinutes, 0)));
  const AR = await import("../src/app/api/action/route");
  const { signToken } = await import("../src/lib/auth");
  const page1 = await (await AR.POST(new Request(`https://x/api/action?t=${encodeURIComponent(await signToken({ did: emDl.id, act: "done" }, "1d"))}`, { method: "POST" }))).text();
  const undoT = decodeURIComponent(page1.match(/action\?t=([^"]+)"/)![1]);
  assert.match(page1, /Undo/, "email page offers Undo");
  await AR.POST(new Request(`https://x/api/action?t=${encodeURIComponent(undoT)}`, { method: "POST" }));
  assert.equal((await db().select().from(reminders).where(eq(reminders.id, emR.id)))[0].status, "active", "email Undo works");
  }

  // ---------------------------------------------------------------- Credit cards
  {
    const U2 = await import("../src/lib/undo");
    const { completions } = await import("../src/db");
    const CD = await import("../src/lib/cards");
    // Bill on the 20th, pay by the 5th (next month).
    assert.deepEqual(CD.cycleDates(20, 5, "2026-11-27"), { last: "2026-11-20", next: "2026-12-20", due: "2026-12-05" });
    assert.deepEqual(CD.cycleDates(20, 5, "2026-11-10"), { last: "2026-10-20", next: "2026-11-20", due: "2026-11-05" });
    // Bill on the 31st clamps to short months; due later the same month.
    assert.deepEqual(CD.cycleDates(31, 15, "2026-03-01"), { last: "2026-02-28", next: "2026-03-31", due: "2026-03-15" });
    assert.deepEqual(CD.cycleDates(1, 21, "2026-01-01"), { last: "2026-01-01", next: "2026-02-01", due: "2026-01-21" });
    const fake = { id: "c", openingBalancePaise: -100000, creditLimitPaise: 5000000, statementDay: 20, dueDay: 5 };
    const t = (type: string, amt: number, date: string, to = false) => ({ type, amountPaise: amt * 100, date, accountId: to ? "bank" : "c", toAccountId: to ? "c" : null });
    const sum = CD.summarize(fake, [t("expense", 2000, "2026-11-10"), t("expense", 500, "2026-11-25"), t("transfer", 1000, "2026-11-26", true)], "2026-11-27");
    assert.equal(sum.billPaise, 300000, "bill = owed at statement (1000 opening + 2000)");
    assert.equal(sum.duePaise, 200000, "part-paid");
    assert.equal(sum.unbilledPaise, 50000);
    assert.equal(sum.outstandingPaise, 250000);
    assert.equal(sum.availablePaise, 5000000 - 250000);
    assert.equal(sum.status, "due");
    assert.equal(CD.summarize(fake, [t("transfer", 1000, "2026-11-21", true)], "2026-11-27").status, "paid");
    assert.equal(CD.summarize(fake, [], "2026-12-07").status, "overdue");
    assert.equal(CD.summarize({ ...fake, statementDay: null, dueDay: null }, [], "2026-11-27").status, "setup");

    // End to end: card with bill/due days gets a monthly reminder with the amount due.
    const ACR = await import("../src/app/api/accounts/route");
    const bankRes = await ACR.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA Bank", kind: "bank", openingBalance: 50000 }) }));
    const bank = (await bankRes.json()).account;
    const dayOf = (offset: number) => Number(local(60 * 24 * offset).date.slice(8, 10));
    const cardRes = await ACR.POST(
      new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA Card", kind: "card", openingBalance: 0, creditLimit: 100000, statementDay: dayOf(-5), dueDay: dayOf(10), payFromId: bank.id }) }),
    );
    const card = (await cardRes.json()).account;
    const { accounts: accT } = await import("../src/db");
    let [cardRow] = await db().select().from(accT).where(eq(accT.id, card.id));
    assert.ok(cardRow.reminderId, "bill reminder created");
    // Spend before the bill date (on this bill) and today (next bill).
    await ct2([
      { type: "expense", amount: 3000, category: "Shopping", note: "QA card old", date: local(-60 * 24 * 40).date, accountId: card.id },
      { type: "expense", amount: 700, category: "Food", note: "QA card new", date: local(0).date, accountId: card.id },
    ]);
    const s1 = (await CD.cardSummaries()).get(card.id)!;
    assert.equal(s1.billPaise, 300000);
    assert.equal(s1.unbilledPaise, 70000);
    assert.equal(s1.status, "due");
    const [billR] = await db().select().from(reminders).where(eq(reminders.id, cardRow.reminderId!));
    assert.equal(billR.amountPaise, 300000, "reminder shows the amount due");
    assert.equal(billR.title, "Pay QA Card bill");
    // "Log paid" on the reminder = transfer from the bank to the card, not new spending.
    const { localToUtc } = await import("../src/lib/time");
    const occ = localToUtc(s1.dueDate!, "10:00");
    const FN = await import("../src/lib/finance");
    const { undoId: payUndo } = await U2.track(() => FN.logReminderPayment(billR.id, occ));
    const [payTx] = await db().select().from(transactions).where(eq(transactions.reminderId, billR.id));
    assert.equal(payTx.type, "transfer", "card bill payment is a transfer");
    assert.equal(payTx.accountId, bank.id);
    assert.equal(payTx.toAccountId, card.id);
    const s2 = (await CD.cardSummaries()).get(card.id)!;
    assert.equal(s2.status, "paid");
    assert.equal(s2.outstandingPaise, 70000, "only the new spend is owed");
    assert.equal((await db().select().from(completions).where(and(eq(completions.reminderId, billR.id), eq(completions.occurrenceAt, occ)))).length, 1, "this month ticked off");
    const MP3 = await import("../src/lib/moneyplus");
    const listed = (await MP3.listAccounts()).find((a) => a.id === card.id)!;
    assert.equal(listed.card?.status, "paid");
    assert.equal((await MP3.listAccounts()).find((a) => a.id === bank.id)!.balancePaise, 5000000 - 300000, "bank paid it");
    // Undo the payment → bill due again and the tick is gone.
    await U2.undoActivity(payUndo!);
    assert.equal((await CD.cardSummaries()).get(card.id)!.status, "due");
    assert.equal((await db().select().from(completions).where(and(eq(completions.reminderId, billR.id), eq(completions.occurrenceAt, occ)))).length, 0, "untick on undo");
    // Turning it into a bank account removes the bill reminder.
    const ACI = await import("../src/app/api/accounts/[id]/route");
    await ACI.PATCH(new Request("https://x", { method: "PATCH", body: JSON.stringify({ name: "QA Card", kind: "bank", openingBalance: 0 }) }), { params: Promise.resolve({ id: card.id }) });
    [cardRow] = await db().select().from(accT).where(eq(accT.id, card.id));
    assert.equal(cardRow.reminderId, null);
    assert.equal((await db().select().from(reminders).where(eq(reminders.id, billR.id))).length, 0, "reminder removed");
  }

  // ---------------------------------------------------------------- Savings
  {
    const SV = await import("../src/lib/savings");
    const U3 = await import("../src/lib/undo");
    const { savingEntries: seT, savings: svT } = await import("../src/db");
    const MP4 = await import("../src/lib/moneyplus");
    const bank = (await MP4.listAccounts()).find((a) => a.name === "QA Bank")!;
    const bankBefore = bank.balancePaise;
    // FD of ₹1,00,000 paid from the bank, maturing in 2 months → reminder.
    const fd = await SV.createSaving({ name: "QA FD", kind: "fd", institution: "SBI", ratePct: 7.1, maturityDate: local(60 * 24 * 60).date, startAmount: 100000, fromAccountId: bank.id });
    let [fdRow] = await db().select().from(svT).where(eq(svT.id, fd.id));
    assert.ok(fdRow.reminderId, "maturity reminder");
    assert.equal((await MP4.listAccounts()).find((a) => a.id === bank.id)!.balancePaise, bankBefore - 10000000, "bank paid for the FD (transfer)");
    const spentBefore = (await db().select().from(transactions).where(eq(transactions.type, "expense"))).length;
    // Interest, a top-up and a withdrawal.
    await SV.addEntry(fd.id, { type: "growth", amount: 1775, date: local(0).date, note: "Q3 interest" });
    await SV.addEntry(fd.id, { type: "deposit", amount: 5000, date: local(0).date });
    await SV.addEntry(fd.id, { type: "withdraw", amount: 2000, date: local(0).date, accountId: bank.id });
    let d = (await SV.getSaving(fd.id))!;
    assert.equal(d.valuePaise, (100000 + 1775 + 5000 - 2000) * 100);
    assert.equal(d.growthPaise, 177500);
    assert.equal(d.investedPaise, 103000 * 100);
    assert.equal((await db().select().from(transactions).where(eq(transactions.type, "expense"))).length, spentBefore, "savings never count as spending");
    await assert.rejects(() => SV.addEntry(fd.id, { type: "withdraw", amount: 999999, date: local(0).date }), /Only/);
    // Mutual fund: "it's worth ₹X now" records the profit or loss.
    const mf = await SV.createSaving({ name: "QA Index fund", kind: "mutual_fund", startAmount: 50000 });
    await SV.addEntry(mf.id, { type: "value", amount: 56000, date: local(0).date });
    await SV.addEntry(mf.id, { type: "value", amount: 54500, date: local(0).date });
    d = (await SV.getSaving(mf.id))!;
    assert.equal(d.valuePaise, 5450000);
    assert.equal(d.growthPaise, 450000, "profit 6000 then loss 1500");
    assert.equal(d.returnPct, 9);
    assert.equal(d.entries.filter((e) => e.type === "growth" && e.amountPaise < 0).length, 1, "loss is a negative growth");
    const all = await SV.listSavings();
    assert.ok(all.total.valuePaise >= d.valuePaise + 10477500);
    // Undo: delete the FD with its history → back; removing an entry also removes its bank transfer.
    const { undoId } = await U3.track(() => SV.deleteSaving(fd.id));
    assert.equal((await db().select().from(svT).where(eq(svT.id, fd.id))).length, 0);
    await U3.undoActivity(undoId!);
    assert.equal((await db().select().from(seT).where(eq(seT.savingId, fd.id))).length, 4, "FD and history back");
    const wd = (await db().select().from(seT).where(and(eq(seT.savingId, fd.id), eq(seT.type, "withdraw"))))[0];
    await SV.deleteEntry(wd.id);
    assert.equal((await db().select().from(transactions).where(eq(transactions.id, wd.transactionId!))).length, 0, "linked transfer removed");
    // Clearing the maturity date removes the reminder.
    await SV.updateSaving(fd.id, { name: "QA FD", kind: "fd", maturityDate: null });
    [fdRow] = await db().select().from(svT).where(eq(svT.id, fd.id));
    assert.equal(fdRow.reminderId, null);
  }

  // ---------------------------------------------------------------- Two cards on one limit
  {
    const CD2 = await import("../src/lib/cards");
    const ACR2 = await import("../src/app/api/accounts/route");
    const mk = async (body: object) => (await (await ACR2.POST(new Request("https://x", { method: "POST", body: JSON.stringify(body) }))).json()).account;
    const a = await mk({ name: "QA Amazon card", kind: "card", openingBalance: -30000, creditLimit: 100000 });
    const b = await mk({ name: "QA Flipkart card", kind: "card", openingBalance: -20000, creditLimit: 99999, sharedLimitId: a.id });
    assert.equal(b.creditLimitPaise, null, "sharing card keeps no limit of its own");
    const c = await mk({ name: "QA Third card", kind: "card", openingBalance: 0, sharedLimitId: b.id });
    assert.equal(c.sharedLimitId, a.id, "points at the card that holds the limit");
    const sums = await CD2.cardSummaries();
    for (const id of [a.id, b.id, c.id]) {
      const sm = sums.get(id)!;
      assert.equal(sm.limitPaise, 10000000);
      assert.equal(sm.availablePaise, 5000000, "available counts both cards");
      assert.equal(sm.usedPct, 50);
      assert.equal(sm.sharedWith.length, 2);
    }
    assert.equal(sums.get(a.id)!.outstandingPaise, 3000000, "each card still has its own balance");
    // A card can't share with itself.
    const ACI2 = await import("../src/app/api/accounts/[id]/route");
    const self = await (await ACI2.PATCH(new Request("https://x", { method: "PATCH", body: JSON.stringify({ name: "QA Amazon card", kind: "card", openingBalance: -30000, creditLimit: 100000, sharedLimitId: a.id }) }), { params: Promise.resolve({ id: a.id }) })).json();
    assert.equal(self.account.sharedLimitId, null);
  }

  // ---------------------------------------------------------------- Paid with + SIPs/EMIs
  {
    const AM = await import("../src/lib/account-match");
    const accs = [
      { id: "sbi", name: "SBI savings", kind: "bank" },
      { id: "hdfc", name: "HDFC Millennia", kind: "card" },
      { id: "icici", name: "ICICI Amazon Pay card", kind: "card" },
    ];
    assert.deepEqual(AM.matchAccount("lunch 200 on hdfc card", accs), { accountId: "hdfc", method: "card" });
    assert.deepEqual(AM.matchAccount("petrol 1500 from SBI via gpay", accs), { accountId: "sbi", method: "upi" });
    assert.deepEqual(AM.matchAccount("amazon order 999 icici", accs), { accountId: "icici", method: "card" });
    assert.deepEqual(AM.matchAccount("tea 20 cash", accs), { accountId: null, method: "cash" });
    assert.deepEqual(AM.matchAccount("tea 20", accs), { accountId: null, method: null });
    const r = AM.attachAccounts({ transactions: [{ type: "expense", amount: 200, category: "Food", date: local(0).date } as import("../src/lib/money").TransactionInput] }, "lunch 200 hdfc", accs);
    assert.equal(r.transactions[0].accountId, "hdfc");

    const AP = await import("../src/lib/autopay");
    assert.deepEqual(AP.dueDates({ day: 31, startDate: "2026-01-15" }, "2026-01-01", "2026-04-30"), ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
    // Daily, weekly (2026-11-27 is a Friday = 5) and yearly SIPs.
    assert.deepEqual(AP.dueDates({ frequency: "daily", day: 1, startDate: "2026-11-27" }, "2026-11-27", "2026-11-29"), ["2026-11-27", "2026-11-28", "2026-11-29"]);
    assert.deepEqual(AP.dueDates({ frequency: "weekly", day: 5, startDate: "2026-11-01" }, "2026-11-01", "2026-11-30"), ["2026-11-06", "2026-11-13", "2026-11-20", "2026-11-27"]);
    assert.deepEqual(AP.dueDates({ frequency: "yearly", day: 29, month: 2, startDate: "2027-01-01" }, "2027-01-01", "2029-01-01"), ["2027-02-28", "2028-02-29"]);
    assert.equal(AP.nextDue({ frequency: "weekly", day: 1, startDate: "2026-11-27" }, "2026-11-27"), "2026-11-30");
    assert.equal(AP.scheduleLabel({ frequency: "weekly", day: 1 }), "Every Monday");
    assert.equal(AP.scheduleLabel({ frequency: "yearly", day: 15, month: 3 }), "Every 15 Mar");
    const { localToUtc } = await import("../src/lib/time");
    const { autopays: apT, autopayRuns: runT, savingEntries: seT2 } = await import("../src/db");
    const MP5 = await import("../src/lib/moneyplus");
    const SV2 = await import("../src/lib/savings");
    const ACR3 = await import("../src/app/api/accounts/route");
    const bank = (await (await ACR3.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA Autopay Bank", kind: "bank", openingBalance: 3000 }) }))).json()).account;
    const today = local(0).date;
    const tomorrow = local(60 * 24).date;
    const fund = await SV2.createSaving({ name: "QA SIP fund", kind: "mutual_fund" });
    const sip = await AP.createAutopay({ kind: "sip", name: "QA SIP", amount: 5000, frequency: "monthly", day: Number(tomorrow.slice(8)), accountId: bank.id, savingId: fund.id, paidBefore: 0, active: true });
    // Tomorrow's SIP is ₹5,000 but the bank has ₹3,000 → a reminder today at 7pm to add ₹2,000.
    await AP.checkAutopays(localToUtc(today, "09:00"));
    let [sipRow] = await db().select().from(apT).where(eq(apT.id, sip.id));
    assert.ok(sipRow.alertReminderId, "low-balance reminder made");
    const [alertR] = await db().select().from(reminders).where(eq(reminders.id, sipRow.alertReminderId!));
    assert.match(alertR.title, /Add ₹2,000 to QA Autopay Bank/);
    assert.equal((await AP.listAutopays()).find((x) => x.id === sip.id)!.short, 200000);
    // Top up → the reminder is withdrawn.
    await ct2([{ type: "income", amount: 2500, category: "Salary", date: today, accountId: bank.id }]);
    await AP.checkAutopays(localToUtc(today, "09:30"));
    [sipRow] = await db().select().from(apT).where(eq(apT.id, sip.id));
    assert.equal(sipRow.alertReminderId, null, "reminder withdrawn after top-up");
    assert.equal((await db().select().from(reminders).where(eq(reminders.id, alertR.id))).length, 0);
    // Nothing happens before 7am; on the day it's paid once (bank → saving, a transfer).
    assert.equal((await AP.runAutopays(localToUtc(tomorrow, "06:00"))).length, 0, "waits until 7am");
    const paid = await AP.runAutopays(localToUtc(tomorrow, "08:00"));
    assert.equal(paid.filter((x) => x.label.includes("QA SIP")).length, 1);
    assert.equal((await AP.runAutopays(localToUtc(tomorrow, "09:00"))).filter((x) => x.label.includes("QA SIP")).length, 0, "never twice");
    assert.equal((await db().select().from(seT2).where(eq(seT2.savingId, fund.id))).length, 1);
    assert.equal((await MP5.listAccounts()).find((a) => a.id === bank.id)!.balancePaise, 50000, "₹3,000 + ₹2,500 − ₹5,000");
    const tgSent = tgCalls.filter((c) => c.method === "sendMessage").at(-1)!;
    assert.match(String(tgSent.body.text), /Auto-paid/);
    // EMI: 2 in total, 1 already paid → today's is the last; it's spending and then it stops.
    const card = (await (await ACR3.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA EMI card", kind: "card", openingBalance: 0, creditLimit: 50000 }) }))).json()).account;
    const emi = await AP.createAutopay({ kind: "emi", name: "QA Phone", amount: 2000, frequency: "monthly", day: Number(today.slice(8)), accountId: card.id, totalCount: 2, paidBefore: 1, lender: "Bajaj", active: true });
    await AP.runAutopays(localToUtc(today, "23:30"));
    const [emiTx] = await db().select().from(transactions).where(and(eq(transactions.accountId, card.id), eq(transactions.category, "EMI/Loans")));
    assert.equal(emiTx.amountPaise, 200000);
    assert.equal(emiTx.note, "QA Phone EMI 2/2");
    assert.equal(emiTx.method, "card");
    assert.equal((await db().select().from(apT).where(eq(apT.id, emi.id)))[0].active, false, "stops after the last EMI");
    assert.equal((await import("../src/lib/cards").then((m) => m.cardSummaries())).get(card.id)!.outstandingPaise, 200000, "EMI on the card counts towards it");
    const listed = (await AP.listAutopays()).find((x) => x.id === emi.id)!;
    assert.equal(listed.remainingCount, 0);
    assert.equal((await db().select().from(runT).where(eq(runT.autopayId, emi.id))).length, 1);
    // A daily SIP pays every day, once a day.
    const daily = await AP.createAutopay({ kind: "sip", name: "QA Daily SIP", amount: 100, frequency: "daily", day: 1, accountId: bank.id, savingId: fund.id, paidBefore: 0, active: true });
    assert.equal(daily.startDate, today);
    await AP.runAutopays(localToUtc(tomorrow, "10:00"));
    await AP.runAutopays(localToUtc(tomorrow, "11:00"));
    assert.deepEqual((await db().select().from(runT).where(eq(runT.autopayId, daily.id))).map((r) => r.dueDate).sort(), [today, tomorrow], "today and tomorrow, once each");
  }

  // ---------------------------------------------------------------- Interest added by itself
  {
    const SV3 = await import("../src/lib/savings");
    const { savingEntries: seT3, savings: svT3 } = await import("../src/db");
    // Quarterly from 15 Jan, maturing 1 Aug: Apr 15, Jul 15, then 17 days on 1 Aug.
    assert.deepEqual(
      SV3.interestDates({ interestFreq: "quarterly", interestFrom: "2026-01-15", maturityDate: "2026-08-01" }, "2026-01-15", "2026-12-31").map((d) => d.date),
      ["2026-04-15", "2026-07-15", "2026-08-01"],
    );
    assert.equal(SV3.interestDates({ interestFreq: "yearly", interestFrom: "2024-02-29" }, "2024-02-29", "2026-03-01")[1].date, "2026-02-28");
    // An FD of ₹1,00,000 at 8% with monthly interest, counting from a month before today.
    const t0 = local(0).date;
    const from = (() => {
      const [y, m, d] = t0.split("-").map(Number);
      return new Date(Date.UTC(y, m - 2, Math.min(d, 28))).toISOString().slice(0, 10);
    })();
    const fd = await SV3.createSaving({ name: "QA Interest FD", kind: "fd", ratePct: 8, interestFreq: "monthly", interestFrom: from, startAmount: 100000 });
    // Never back-dated: the month that already passed isn't added.
    await SV3.creditInterest(new Date());
    assert.equal((await db().select().from(seT3).where(and(eq(seT3.savingId, fd.id), eq(seT3.type, "growth")))).length, 0, "no back-dated interest");
    // Pretend the last interest date was a month ago → the next one is due and gets added once.
    await db().update(svT3).set({ lastInterestDate: from }).where(eq(svT3.id, fd.id));
    const { localToUtc } = await import("../src/lib/time");
    const added = await SV3.creditInterest(localToUtc(t0, "23:00"));
    const growth = await db().select().from(seT3).where(and(eq(seT3.savingId, fd.id), eq(seT3.type, "growth")));
    if (Number(t0.slice(8)) <= 28) {
      assert.equal(added.length, 1);
      assert.equal(growth[0].amountPaise, Math.round((10000000 * 8) / 12 / 100), "₹666.67 for a month at 8%");
      assert.equal((await SV3.creditInterest(localToUtc(t0, "23:30"))).length, 0, "once");
      assert.equal((await SV3.getSaving(fd.id))!.nextInterest!.paise, Math.round(((10000000 + growth[0].amountPaise) * 8) / 12 / 100), "compounds");
    }
    // Paid out: the interest goes to the bank, the FD stays the same.
    const MP6 = await import("../src/lib/moneyplus");
    const bk = (await MP6.listAccounts()).find((a) => a.name === "QA Autopay Bank")!;
    const fd2 = await SV3.createSaving({ name: "QA Payout FD", kind: "fd", ratePct: 12, interestFreq: "monthly", interestFrom: from, interestAccountId: bk.id, startAmount: 50000 });
    await db().update(svT3).set({ lastInterestDate: from }).where(eq(svT3.id, fd2.id));
    await SV3.creditInterest(localToUtc(t0, "23:00"));
    if (Number(t0.slice(8)) <= 28) {
      const d2 = (await SV3.getSaving(fd2.id))!;
      assert.equal(d2.valuePaise, 5000000, "value unchanged");
      assert.equal(d2.growthPaise, 50000, "₹500 earned");
      assert.equal((await MP6.listAccounts()).find((a) => a.id === bk.id)!.balancePaise, bk.balancePaise + 50000, "bank got it");
    }
  }

  // ---------------------------------------------------------------- Paid early + unlink
  {
    const AP2 = await import("../src/lib/autopay");
    const U4 = await import("../src/lib/undo");
    const { localToUtc } = await import("../src/lib/time");
    const { autopays: apT2, autopayRuns: runT2, transactions: txT } = await import("../src/db");
    const MP7 = await import("../src/lib/moneyplus");
    const bank2 = (await MP7.listAccounts()).find((a) => a.name === "QA Autopay Bank")!;
    const d5 = local(60 * 24 * 5).date;
    const emi = await AP2.createAutopay({ kind: "emi", name: "QA Early EMI", amount: 1000, frequency: "monthly", day: Number(d5.slice(8)), accountId: bank2.id, totalCount: 3, paidBefore: 0, active: true });
    const before = (await AP2.listAutopays()).find((x) => x.id === emi.id)!;
    assert.equal(before.nextDate, d5);
    // Pay the EMI due in 5 days today.
    const { value: early, undoId } = await U4.track(() => AP2.payEarly(emi.id));
    assert.equal(early.dueDate, d5);
    const [tx] = await db().select().from(txT).where(and(eq(txT.accountId, bank2.id), eq(txT.category, "EMI/Loans")));
    assert.equal(tx.date, local(0).date, "recorded today");
    assert.match(tx.note!, /EMI 1\/3 \(paid early, due/);
    const after = (await AP2.listAutopays()).find((x) => x.id === emi.id)!;
    assert.equal(after.paidCount, 1);
    assert.ok(after.nextDate! > d5, "next one moves to the month after");
    // On the due date nothing more is taken.
    await AP2.runAutopays(localToUtc(d5, "09:00"));
    assert.equal((await db().select().from(runT2).where(eq(runT2.autopayId, emi.id))).length, 1, "no second payment on the due date");
    // Undo frees the date again → paid on the day as usual.
    await U4.undoActivity(undoId!);
    assert.equal((await db().select().from(runT2).where(eq(runT2.autopayId, emi.id))).length, 0);
    assert.equal((await AP2.listAutopays()).find((x) => x.id === emi.id)!.nextDate, d5);
    await AP2.runAutopays(localToUtc(d5, "09:00"));
    assert.equal((await db().select().from(runT2).where(eq(runT2.autopayId, emi.id))).length, 1, "paid on the day after undo");
    // Paying the last ones early finishes the EMI; undo turns it back on.
    await AP2.payEarly(emi.id);
    const { undoId: lastUndo } = await U4.track(() => AP2.payEarly(emi.id));
    assert.equal((await db().select().from(apT2).where(eq(apT2.id, emi.id)))[0].active, false, "finished");
    await assert.rejects(() => AP2.payEarly(emi.id), /already paid|Nothing left/);
    await U4.undoActivity(lastUndo!);
    assert.equal((await db().select().from(apT2).where(eq(apT2.id, emi.id)))[0].active, true, "back on after undo");

    // Paid early from a different account, or from "Other" (no balance changes).
    const emi2 = await AP2.createAutopay({ kind: "emi", name: "QA Other-acct EMI", amount: 700, frequency: "monthly", day: Number(d5.slice(8)), accountId: bank2.id, totalCount: 5, paidBefore: 0, active: true });
    const card2 = (await MP7.listAccounts()).find((a) => a.kind === "card")!;
    await AP2.payEarly(emi2.id, null, new Date(), card2.id);
    const [onCard] = await db().select().from(txT).where(and(eq(txT.accountId, card2.id), eq(txT.amountPaise, 70000)));
    assert.equal(onCard.method, "card", "paid from the card this time");
    const balBefore = (await MP7.listAccounts()).find((a) => a.id === bank2.id)!.balancePaise;
    await AP2.payEarly(emi2.id, null, new Date(), null);
    const other = (await db().select().from(txT).where(eq(txT.amountPaise, 70000))).find((t) => !t.accountId)!;
    assert.ok(other, "Other: recorded with no account");
    assert.equal((await MP7.listAccounts()).find((a) => a.id === bank2.id)!.balancePaise, balBefore, "usual bank untouched");
    assert.equal((await AP2.listAutopays()).find((x) => x.id === emi2.id)!.paidCount, 2);

    // Unlink: the money was already in the fund.
    const SV4 = await import("../src/lib/savings");
    const atom = await SV4.createSaving({ name: "QA Atom", kind: "mutual_fund" });
    const bal0 = (await MP7.listAccounts()).find((a) => a.id === bank2.id)!.balancePaise;
    const e = (await SV4.addEntry(atom.id, { type: "deposit", amount: 2309, date: local(0).date, accountId: bank2.id }))!;
    assert.equal((await MP7.listAccounts()).find((a) => a.id === bank2.id)!.balancePaise, bal0 - 230900);
    await SV4.unlinkEntry(e.id);
    assert.equal((await MP7.listAccounts()).find((a) => a.id === bank2.id)!.balancePaise, bal0, "bank back");
    assert.equal((await SV4.getSaving(atom.id))!.valuePaise, 230900, "fund keeps it");
  }

  // ---------------------------------------------------------------- Self transfer
  {
    const SV5 = await import("../src/lib/savings");
    const U5 = await import("../src/lib/undo");
    const MP8 = await import("../src/lib/moneyplus");
    const ACR4 = await import("../src/app/api/accounts/route");
    const mk = async (name: string, open: number) => (await (await ACR4.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name, kind: "bank", openingBalance: open }) }))).json()).account;
    const a = await mk("QA ST A", 10000);
    const b = await mk("QA ST B", 0);
    const s1 = await SV5.createSaving({ name: "QA ST fund", kind: "mutual_fund", startAmount: 5000 });
    const s2 = await SV5.createSaving({ name: "QA ST gold", kind: "gold" });
    const bal = async (id: string) => (await MP8.listAccounts()).find((x) => x.id === id)!.balancePaise;
    const val = async (id: string) => (await SV5.getSaving(id))!.valuePaise;
    const spend0 = (await db().select().from(transactions).where(eq(transactions.type, "expense"))).length;
    const day = local(0).date;
    await SV5.selfTransfer({ from: { kind: "account", id: a.id }, to: { kind: "account", id: b.id }, amount: 3000, date: day });
    assert.equal(await bal(a.id), 700000);
    assert.equal(await bal(b.id), 300000);
    await SV5.selfTransfer({ from: { kind: "account", id: b.id }, to: { kind: "saving", id: s1.id }, amount: 1000, date: day });
    assert.equal(await bal(b.id), 200000);
    assert.equal(await val(s1.id), 600000);
    await SV5.selfTransfer({ from: { kind: "saving", id: s1.id }, to: { kind: "account", id: a.id }, amount: 500, date: day });
    assert.equal(await val(s1.id), 550000);
    assert.equal(await bal(a.id), 750000);
    const { undoId } = await U5.track(() => SV5.selfTransfer({ from: { kind: "saving", id: s1.id }, to: { kind: "saving", id: s2.id }, amount: 2000, date: day }));
    assert.equal(await val(s1.id), 350000);
    assert.equal(await val(s2.id), 200000);
    assert.equal((await SV5.getSaving(s2.id))!.investedPaise, 200000, "counts as money put in");
    await assert.rejects(() => SV5.selfTransfer({ from: { kind: "saving", id: s2.id }, to: { kind: "account", id: a.id }, amount: 99999, date: day }), /Only/);
    await assert.rejects(() => SV5.selfTransfer({ from: { kind: "account", id: a.id }, to: { kind: "account", id: a.id }, amount: 1, date: day }), /different/);
    assert.equal((await db().select().from(transactions).where(eq(transactions.type, "expense"))).length, spend0, "never spending");
    // One Undo puts a saving → saving move back on both sides.
    await U5.undoActivity(undoId!);
    assert.equal(await val(s1.id), 550000);
    assert.equal(await val(s2.id), 0);
  }

  // ---------------------------------------------------------------- Payments ↔ debts
  {
    const MP9 = await import("../src/lib/moneyplus");
    const U9 = await import("../src/lib/undo");
    const TR9 = await import("../src/app/api/transactions/route");
    const TID9 = await import("../src/app/api/transactions/[id]/route");
    const day = local(0).date;
    const post = (body: unknown) => TR9.POST(new Request("https://x", { method: "POST", body: JSON.stringify(body) }));
    const exp = (amount: number, note: string) => ({ type: "expense", amount, category: "Food", note, date: day });
    const inc = (amount: number, note: string) => ({ type: "income", amount, category: "Other", note, date: day });
    const due = async (id: string) => (await db().select().from(dues).where(eq(dues.id, id)))[0];

    // Expense → "QA Nimmi owes me for this" (part of it).
    const r1 = await post({ items: [exp(900, "QA debt dinner")], debt: { action: "create", person: "QA Nimmi", amount: 300 } });
    const j1 = await r1.json();
    assert.equal(j1.debt.created, true);
    const d1 = await due(j1.debt.due.id);
    assert.equal(d1.direction, "they_owe");
    assert.equal(d1.amountPaise, 30000);
    assert.equal(d1.note, "QA debt dinner");
    assert.ok(d1.reminderId, "collect reminder");
    // One Undo removes both the entry and the debt.
    await U9.undoActivity(r1.headers.get("x-undo-id")!);
    assert.equal((await db().select().from(transactions).where(eq(transactions.id, j1.created[0].id))).length, 0);
    assert.equal((await db().select().from(dues).where(eq(dues.id, d1.id))).length, 0, "debt undone with the entry");

    // Income → "borrowed from QA Ravi".
    const j2 = await (await post({ items: [inc(2000, "QA loan")], debt: { action: "create", person: "QA Ravi" } })).json();
    const owe = await due(j2.debt.due.id);
    assert.equal(owe.direction, "i_owe");
    assert.equal(owe.amountPaise, 200000);

    // Part payback as an expense → ₹1,500 left, reminder title follows.
    const txCount = (await db().select().from(transactions)).length;
    const r3 = await post({ items: [exp(500, "QA part payback")], debt: { action: "settle", dueId: owe.id } });
    const j3 = await r3.json();
    assert.equal(j3.debt.leftPaise, 150000);
    assert.equal((await due(owe.id)).amountPaise, 150000);
    assert.equal((await due(owe.id)).settledAt, null);
    assert.match((await db().select().from(reminders).where(eq(reminders.id, owe.reminderId!)))[0].title, /1,500/);
    assert.equal((await db().select().from(transactions)).length, txCount + 1, "no extra payback entry");
    await U9.undoActivity(r3.headers.get("x-undo-id")!);
    assert.equal((await due(owe.id)).amountPaise, 200000, "undo restores the full debt");
    assert.match((await db().select().from(reminders).where(eq(reminders.id, owe.reminderId!)))[0].title, /2,000/);

    // Wrong direction is refused before anything is saved.
    const before = (await db().select().from(transactions)).length;
    const bad = await post({ items: [inc(100, "QA wrong way")], debt: { action: "settle", dueId: owe.id } });
    assert.equal(bad.status, 400);
    assert.equal((await db().select().from(transactions)).length, before);

    // Full payback → settled, its reminder archived, still just one entry.
    const r4 = await post({ items: [exp(2000, "QA full payback")], debt: { action: "settle", dueId: owe.id } });
    assert.equal((await r4.json()).debt.leftPaise, 0);
    assert.ok((await due(owe.id)).settledAt, "settled");
    assert.equal((await due(owe.id)).transactionId, null, "unsettle won't delete the user's entry");
    assert.equal((await db().select().from(reminders).where(eq(reminders.id, owe.reminderId!)))[0].status, "archived");
    assert.equal((await db().select().from(transactions)).length, before + 1);
    await U9.undoActivity(r4.headers.get("x-undo-id")!);
    assert.equal((await due(owe.id)).settledAt, null, "undo opens the debt again");
    assert.equal((await db().select().from(transactions)).length, before, "and removes the entry");

    // Linking an existing entry from the edit form: income settles what QA Sona owes.
    const [sona] = await MP9.createDues([{ person: "QA Sona", direction: "they_owe", amount: 250 }]);
    const j5 = await (await post({ items: [inc(250, "QA from Sona")] })).json();
    const r5 = await TID9.PATCH(new Request("https://x", { method: "PATCH", body: JSON.stringify({ ...inc(250, "QA from Sona"), debt: { action: "settle", dueId: sona.id } }) }), {
      params: Promise.resolve({ id: j5.created[0].id }),
    });
    assert.equal(r5.status, 200);
    assert.ok((await due(sona.id)).settledAt, "settled from edit");
    const refunds = await db().select().from(transactions).where(eq(transactions.category, "Refund"));
    assert.ok(!refunds.some((t) => t.note?.includes("QA Sona")), "no duplicate Refund income");
  }

  // ---------------------------------------------------------------- Account entries + ticking debt reminders
  {
    const MPa = await import("../src/lib/moneyplus");
    const Ua = await import("../src/lib/undo");
    const SPa = await import("../src/lib/splits");
    const Sa = await import("../src/lib/scheduler");
    const OCC = await import("../src/app/api/occurrence/route");
    const ACRa = await import("../src/app/api/accounts/route");
    const day = local(0).date;
    const mk = async (name: string, open: number) => (await (await ACRa.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name, kind: "bank", openingBalance: open }) }))).json()).account;
    const bank = await mk("QA Stmt bank", 1000);
    const other = await mk("QA Stmt other", 0);
    const bal = async (id: string) => (await MPa.listAccounts()).find((x) => x.id === id)!.balancePaise;
    const occ = (body: unknown) => OCC.POST(new Request("https://x", { method: "POST", body: JSON.stringify(body) }));

    // Statement: in, out, transfer out and in, newest first with the balance after each.
    await createTransactions([
      { type: "income", amount: 500, category: "Salary", date: day, accountId: bank.id },
      { type: "expense", amount: 200, category: "Food", note: "QA stmt lunch", date: day, accountId: bank.id },
      { type: "transfer", amount: 300, category: "Transfer", date: day, accountId: bank.id, toAccountId: other.id },
      { type: "transfer", amount: 100, category: "Transfer", date: day, accountId: other.id, toAccountId: bank.id },
    ]);
    const st = JSON.parse(JSON.stringify(await MPa.accountEntries(bank.id)));
    assert.equal(st.count, 4);
    assert.equal(st.inPaise, 60000);
    assert.equal(st.outPaise, 50000);
    assert.equal(st.entries[0].balanceAfterPaise, await bal(bank.id), "latest balance matches the account");
    assert.equal(st.entries.at(-1).balanceAfterPaise, 150000, "running balance from the opening");
    assert.ok(st.entries.some((e: { otherAccountName: string; signedPaise: number }) => e.otherAccountName === "QA Stmt other" && e.signedPaise === -30000), "transfer out names the other side");
    assert.equal(await MPa.accountEntries("00000000-0000-0000-0000-000000000000"), null);

    // A "Collect ₹400 from P" reminder shows its debt in the agenda…
    const [cd] = await MPa.createDues([{ person: "QA Tick Pooja", direction: "they_owe", amount: 400, remindOn: day }]);
    const [rem] = await db().select().from(reminders).where(eq(reminders.id, cd.reminderId!));
    const ag = await Sa.agenda(new Date(rem.dueAt.getTime() - 1000), new Date(rem.dueAt.getTime() + 1000));
    assert.equal(ag.find((i) => i.reminderId === rem.id)?.debt?.dues[0].id, cd.id, "agenda carries the debt");
    // …and ticking it with an account settles it, adds the income to that account and ticks the reminder.
    const before = await bal(bank.id);
    const r1 = await occ({ reminderId: rem.id, occurrenceAt: rem.dueAt.toISOString(), action: "done", settle: { accountId: bank.id } });
    assert.equal((await r1.json()).settled, 1);
    assert.equal(await bal(bank.id), before + 40000, "money landed in the picked account");
    assert.ok((await db().select().from(dues).where(eq(dues.id, cd.id)))[0].settledAt, "debt settled");
    assert.equal((await db().select().from(completions).where(eq(completions.reminderId, rem.id))).length, 1, "reminder ticked");
    // One Undo puts it all back.
    await Ua.undoActivity(r1.headers.get("x-undo-id")!);
    assert.equal(await bal(bank.id), before);
    assert.equal((await db().select().from(dues).where(eq(dues.id, cd.id)))[0].settledAt, null);
    assert.equal((await db().select().from(completions).where(eq(completions.reminderId, rem.id))).length, 0, "tick undone");

    // Split follow-up: settle only one of two people → reminder stays; the second closes it.
    const sp = (await SPa.createSplit({ title: "QA tick split", amount: 900, category: "Food", date: day, paidBy: "me", method: "equal", people: [{ person: "me" }, { person: "QA Tick A" }, { person: "QA Tick B" }] }))!;
    const [sr] = await db().select().from(reminders).where(eq(reminders.id, sp.reminderId!));
    const ids = sp.dues.map((d) => d.id);
    await occ({ reminderId: sr.id, occurrenceAt: sr.dueAt.toISOString(), action: "done", settle: { dueIds: [ids[0]], accountId: other.id } });
    assert.equal((await db().select().from(completions).where(eq(completions.reminderId, sr.id))).length, 0, "someone still owes → not ticked");
    assert.equal((await MPa.debtsForReminders([sr.id])).get(sr.id)?.dues.length, 1);
    await occ({ reminderId: sr.id, occurrenceAt: sr.dueAt.toISOString(), action: "done", settle: { accountId: other.id } });
    assert.equal((await MPa.debtsForReminders([sr.id])).get(sr.id), undefined, "all settled");
    assert.equal(await bal(other.id), 20000 + 60000, "both paybacks in the picked account");

    // Pay back (i_owe) from an account → expense on it.
    const [owe] = await MPa.createDues([{ person: "QA Tick Hari", direction: "i_owe", amount: 150, remindOn: day }]);
    const [or] = await db().select().from(reminders).where(eq(reminders.id, owe.reminderId!));
    const b2 = await bal(bank.id);
    await occ({ reminderId: or.id, occurrenceAt: or.dueAt.toISOString(), action: "done", settle: { accountId: bank.id } });
    assert.equal(await bal(bank.id), b2 - 15000, "paid from the picked account");

    // Done from Telegram/email: the debt is settled too (no account to pick there).
    const [tg] = await MPa.createDues([{ person: "QA Tick Tele", direction: "they_owe", amount: 50, remindOn: day }]);
    const [tr] = await db().select().from(reminders).where(eq(reminders.id, tg.reminderId!));
    const [dl] = await db().insert(deliveries).values({ reminderId: tr.id, occurrenceAt: tr.dueAt, alertAt: tr.dueAt, dedupeKey: `qa-tick-${tr.id}` }).returning();
    const { performAction: perform } = await import("../src/lib/actions");
    assert.equal((await perform(dl.id, "done", "telegram")).title, "Settled");
    assert.ok((await db().select().from(dues).where(eq(dues.id, tg.id)))[0].settledAt, "settled from telegram");
    assert.ok((await db().select().from(transactions)).some((t) => t.note?.includes("QA Tick Tele") && t.category === "Refund"), "logged as received");
  }

  // ---------------------------------------------------------------- Balance check
  {
    const RC = await import("../src/lib/reconcile");
    const Ur = await import("../src/lib/undo");
    const CHK = await import("../src/app/api/accounts/[id]/check/route");
    const ACRr = await import("../src/app/api/accounts/route");
    const acc = (await (await ACRr.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA Check bank", kind: "bank", openingBalance: 1000 }) }))).json()).account;
    const day = (n: number) => local(n * 1440).date;
    const check = (body: unknown) => CHK.POST(new Request("https://x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: acc.id }) });
    await createTransactions([
      { type: "income", amount: 500, category: "Salary", note: "QA chk salary", date: day(-5), accountId: acc.id },
      { type: "expense", amount: 149, category: "Bills", note: "QA chk yt", date: day(-3), accountId: acc.id },
      { type: "expense", amount: 149, category: "Bills", note: "QA chk yt", date: day(-2), accountId: acc.id },
      { type: "expense", amount: 300, category: "Food", note: "QA chk dinner", date: day(-1), accountId: acc.id },
      { type: "expense", amount: 75, category: "Food", note: "QA chk tea (no account)", date: day(0) },
    ]);
    // Remindo: 1000 + 500 − 149 − 149 − 300 = 902.
    const m = await (await check({ bank: 902, date: day(0) })).json();
    assert.equal(m.appPaise, 90200);
    assert.equal(m.gapPaise, 0);
    assert.ok(m.suggestions.some((s: { kind: string }) => s.kind === "duplicate"), "flags the twice-added entry even when it matches");
    // As of an earlier day: only entries up to then.
    assert.equal((await RC.analyzeBalance(acc.id, 0, day(-4)))!.appPaise, 150000);
    // Bank shows 75 less → the tea with no account is exactly the gap.
    const off = await RC.analyzeBalance(acc.id, 82700, day(0));
    assert.equal(off!.gapPaise, 7500);
    const un = off!.suggestions.find((s) => s.kind === "unassigned");
    assert.ok(un && un.amountPaise === 7500, "points at the entry with no account");
    // Bank shows 149 more → one YouTube entry (an expense the size of the gap) is suspect.
    const dup = await RC.analyzeBalance(acc.id, 105100, day(0));
    assert.ok(dup!.suggestions.some((s) => s.kind === "exact" && s.amountPaise === 14900));
    // Bank shows 600 more → the 300 dinner saved as an expense instead of income? (off by 2×)
    assert.ok((await RC.analyzeBalance(acc.id, 150200, day(0)))!.suggestions.some((s) => s.kind === "flipped"));
    // Save as matched; later checks only look at entries after it.
    const s1 = await check({ bank: 902, date: day(-1), save: true });
    assert.equal(s1.status, 200);
    assert.equal((await RC.lastMatch(acc.id))!.date, day(-1));
    await createTransactions([{ type: "expense", amount: 50, category: "Food", note: "QA chk after", date: day(0), accountId: acc.id }]);
    const after = await RC.analyzeBalance(acc.id, 85200, day(0));
    assert.equal(after!.since, day(-1));
    assert.equal(after!.sinceCount, 1);
    // Can't find it → adjustment closes the gap (an expense when Remindo shows more).
    const adj = await (await check({ bank: 800, date: day(0), save: true, adjust: true })).json();
    assert.equal(adj.check.appPaise, 85200);
    const [t] = await db().select().from(transactions).where(eq(transactions.id, adj.check.adjustmentId));
    assert.equal(t.category, "Adjustment");
    assert.equal(t.type, "expense");
    assert.equal(t.amountPaise, 5200);
    assert.equal((await RC.analyzeBalance(acc.id, 80000, day(0)))!.gapPaise, 0, "now matches");
    // One Undo removes the check and the adjustment.
    const adjRes = await check({ bank: 700, date: day(0), save: true, adjust: true });
    const adj2 = await adjRes.json();
    await Ur.undoActivity(adjRes.headers.get("x-undo-id")!);
    assert.equal((await db().select().from(transactions).where(eq(transactions.id, adj2.check.adjustmentId))).length, 0);
    assert.equal((await RC.listChecks(acc.id)).length, 2);
  }

  // ---------------------------------------------------------------- Bank statement import
  {
    const ST = await import("../src/lib/statement");
    const SM = await import("../src/lib/statement-match");
    const ACRs = await import("../src/app/api/accounts/route");
    // Dates and amounts in the shapes banks use.
    assert.equal(ST.parseDate("05/12/26"), "2026-12-05");
    assert.equal(ST.parseDate("05-Dec-2026"), "2026-12-05");
    assert.equal(ST.parseDate("5 Dec 26"), "2026-12-05");
    assert.equal(ST.parseDate("2026-12-05"), "2026-12-05");
    assert.equal(ST.parseDate("Opening Balance"), null);
    assert.equal(ST.parseAmount("1,23,456.78"), 12345678);
    assert.equal(ST.parseAmount("500.00 Dr"), -50000);
    assert.equal(ST.parseAmount(""), null);
    assert.equal(ST.cleanDescription("UPI-SWIGGY LTD-swiggy@icici-ICIC0DC0099-634512345678-PAYMENT"), "Swiggy Ltd");

    // HDFC net banking Excel/Delimited layout: bank details on top, then the header.
    const table = [
      ["HDFC BANK Ltd.", "", "", "", "", "", ""],
      ["Account No :", "50100XXXXXXXX", "", "", "", "", ""],
      ["Date", "Narration", "Chq./Ref.No.", "Value Dt", "Withdrawal Amt.", "Deposit Amt.", "Closing Balance"],
      ["********", "********", "", "", "", "", ""],
      ["01/12/26", "UPI-SWIGGY-swiggy@icici-ICIC0001-111111111111-UPI", "0000111111111111", "01/12/26", "250.00", "", "5,850.34"],
      ["02/12/26", "NEFT CR-HDFC0000001-ACME PVT LTD-SALARY NOV-N123", "N123", "02/12/26", "", "41,450.00", "47,300.34"],
      ["03/12/26", "UPI-YOUTUBE-youtube@okaxis-UTIB0000-222222222222-UPI", "0000222222222222", "03/12/26", "149.00", "", "47,151.34"],
      ["", "", "", "", "", "", ""],
      ["STATEMENT SUMMARY", "", "", "", "", "", ""],
    ];
    const rows = ST.parseTable(table);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0], { date: "2026-12-01", description: "Swiggy", amountPaise: -25000, balancePaise: 585034 });
    assert.equal(rows[1].amountPaise, 4145000);
    assert.match(rows[1].description, /NEFT/);
    // Single amount column with Dr/Cr.
    const t2 = ST.parseTable([
      ["Txn Date", "Description", "Amount", "Dr/Cr", "Balance"],
      ["01-Dec-2026", "ATM WDL", "1,000.00", "DR", "4,000.00"],
      ["02-Dec-2026", "INTEREST", "12.50", "CR", "4,012.50"],
    ]);
    assert.deepEqual(t2.map((r) => r.amountPaise), [-100000, 1250]);
    // PDF text lines: direction comes from how the balance moved; wrapped narration joins the row above.
    const pdf = ST.parsePdfLines([
      "Statement of account",
      "Opening Balance 6,100.34",
      "01/12/26 UPI-SWIGGY-swiggy@icici-ICIC0001- 0000111111111111 01/12/26 250.00 5,850.34",
      "111111111111-UPI",
      "02/12/26 NEFT CR-HDFC0000001-ACME PVT LTD-SALARY N123 02/12/26 41,450.00 47,300.34",
      "Page 1 of 2",
    ]);
    assert.equal(pdf.length, 2);
    assert.equal(pdf[0].amountPaise, -25000);
    assert.equal(pdf[1].amountPaise, 4145000);
    assert.equal(ST.summarize(rows)!.closingPaise, 4715134);

    // Matching against an account.
    const acc = (await (await ACRs.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA Stmt match", kind: "bank", openingBalance: 6100.34 }) }))).json()).account;
    const [sw, , yt2] = await createTransactions([
      { type: "expense", amount: 250, category: "Food", note: "Swiggy dinner", date: "2026-12-02", accountId: acc.id }, // a day off → still matches
      { type: "expense", amount: 149, category: "Bills", note: "Youtube premium", date: "2026-12-03", accountId: acc.id },
      { type: "expense", amount: 149, category: "Bills", note: "Youtube premium", date: "2026-12-03", accountId: acc.id }, // extra copy
      { type: "income", amount: 41000, category: "Salary", note: "Salary", date: "2026-12-02", accountId: acc.id }, // typo: 41,000 vs 41,450
    ]);
    const m = await SM.matchStatement(acc.id, [...rows, { date: "2026-12-03", description: "ATM WDL", amountPaise: -50000, balancePaise: 4665134 }]);
    assert.equal(m!.counts.matched, 2);
    assert.ok(m!.matched.some((x) => x.app.id === sw.id));
    assert.equal(m!.counts.amountDiffers, 1, "salary typo");
    assert.equal(m!.amountDiffers[0].bank.amountPaise, 4145000);
    assert.equal(m!.counts.missing, 1);
    assert.equal(m!.missing[0].description, "ATM WDL");
    assert.equal(m!.counts.extra, 1);
    assert.ok([yt2.id].includes(m!.extra[0].id) || m!.extra[0].note === "Youtube premium");
    assert.equal(m!.bankAtEndPaise, 4665134);
    assert.equal(m!.appAtEndPaise, 610034 - 25000 - 14900 - 14900 + 4100000);
  }

  // ---------------------------------------------------------------- Entries without an account
  {
    const MPu = await import("../src/lib/moneyplus");
    const Uu = await import("../src/lib/undo");
    const UN = await import("../src/app/api/accounts/unassigned/route");
    const ACRu = await import("../src/app/api/accounts/route");
    const acc = (await (await ACRu.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA Unassigned bank", kind: "bank", openingBalance: 0 }) }))).json()).account;
    const cash = (await (await ACRu.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA Unassigned cash", kind: "cash", openingBalance: 0 }) }))).json()).account;
    const day = local(0).date;
    const [a, b, t] = await createTransactions([
      { type: "expense", amount: 120, category: "Food", note: "QA unassigned lunch", date: day },
      { type: "income", amount: 50, category: "Other", note: "QA unassigned refund", date: day },
      { type: "transfer", amount: 10, category: "Transfer", note: "QA unassigned transfer", date: day, toAccountId: acc.id },
    ]);
    const list = await MPu.unassignedEntries();
    assert.ok(list.entries.some((e) => e.id === a.id) && list.entries.some((e) => e.id === b.id), "listed");
    assert.ok(!list.entries.some((e) => e.id === t.id), "a transfer with one side set isn't 'missing'");
    assert.equal(list.started[acc.id], day);
    const bal = async (id: string) => (await MPu.listAccounts()).find((x) => x.id === id)!.balancePaise;
    const before = await bal(acc.id);
    const res = await UN.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ ids: [a.id, b.id, t.id], accountId: acc.id }) }));
    assert.equal((await res.json()).updated, 2, "transfer left alone");
    assert.equal(await bal(acc.id), before - 12000 + 5000, "balance now includes them");
    assert.ok(!(await MPu.unassignedEntries()).entries.some((e) => e.id === a.id));
    // One Undo takes them off again.
    await Uu.undoActivity(res.headers.get("x-undo-id")!);
    assert.equal(await bal(acc.id), before);
    assert.equal((await db().select().from(transactions).where(eq(transactions.id, a.id)))[0].accountId, null);
    // Cash account fills in the method when there's none.
    const [c] = await createTransactions([{ type: "expense", amount: 30, category: "Food", note: "QA unassigned tea", date: day }]);
    await MPu.assignAccount([c.id], cash.id);
    assert.equal((await db().select().from(transactions).where(eq(transactions.id, c.id)))[0].method, "cash");
    assert.equal((await UN.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ ids: [a.id], accountId: "00000000-0000-0000-0000-000000000000" }) }))).status, 400);
  }

  // ---------------------------------------------------------------- Duplicate warning
  {
    const MPd = await import("../src/lib/moneyplus");
    const TRd = await import("../src/app/api/transactions/route");
    const FVd = await import("../src/app/api/favourites/[id]/route");
    const post = (body: unknown) => TRd.POST(new Request("https://x", { method: "POST", body: JSON.stringify(body) }));
    const day = (n: number) => local(n * 1440).date;
    const yt = (d: string) => ({ type: "expense", amount: 149, category: "Bills", note: "QA dup Youtube", date: d });

    assert.equal((await post({ items: [yt(day(-3))] })).status, 200);
    // Same thing 3 days later → stopped with the look-alike.
    const r1 = await post({ items: [yt(day(0))] });
    assert.equal(r1.status, 409);
    const j1 = await r1.json();
    assert.equal(j1.duplicate.date, day(-3));
    assert.equal(j1.duplicate.sameDay, false);
    // "Add anyway" saves it.
    assert.equal((await post({ items: [yt(day(0))], force: true })).status, 200);
    // Same day is flagged even for things you log daily.
    const lunch = (d: string) => ({ type: "expense" as const, amount: 72.29, category: "Food", note: "QA dup lunch", date: d });
    for (const n of [-6, -5, -4, -3]) await createTransactions([lunch(day(n))]);
    assert.equal((await post({ items: [lunch(day(0))] })).status, 200, "a habit (3+ in 30 days) isn't a duplicate on another day");
    assert.equal((await post({ items: [lunch(day(0))] })).status, 409, "but twice the same day is");
    // Different amount, note or account → fine.
    assert.equal((await post({ items: [{ ...yt(day(0)), amount: 150 }] })).status, 200);
    assert.equal((await post({ items: [{ ...yt(day(0)), note: "QA dup Netflix" }] })).status, 200);
    // Several at once (from a prompt/statement) aren't checked here.
    assert.equal((await post({ items: [yt(day(0)), yt(day(0))] })).status, 200);
    // Favourite chip tapped twice → second tap asks.
    const [fv] = await db().insert(favourites).values({ label: "QA dup chai", payload: { type: "expense", amount: 17, category: "Food", note: "QA dup chai" } }).returning();
    const tap = (force?: boolean) => FVd.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ force }) }), { params: Promise.resolve({ id: fv.id }) });
    assert.equal((await tap()).status, 200);
    const again = await tap();
    assert.equal(again.status, 409);
    assert.equal((await again.json()).duplicate.sameDay, true);
    assert.equal((await tap(true)).status, 200);
    assert.equal(await MPd.findDuplicate({ type: "income", amount: 17, category: "Food", note: "QA dup chai", date: day(0) }), null, "income vs expense differ");
  }

  // ---------------------------------------------------------------- Box challenge (₹20 … ₹2,000)
  {
    const CH = await import("../src/lib/challenge");
    const SVc = await import("../src/lib/savings");
    const Uc = await import("../src/lib/undo");
    const CR = await import("../src/app/api/savings/challenge/route");
    const CB = await import("../src/app/api/savings/[id]/challenge/route");
    const ACRc = await import("../src/app/api/accounts/route");
    const MPc = await import("../src/lib/moneyplus");
    const { savings } = await import("../src/db");
    const lakh = { count: 100, firstPaise: 2000, stepPaise: 2000 };
    assert.equal(CH.challengeTotal(lakh), 10100000, "₹1,01,000");
    assert.equal(CH.boxValue(lakh, 99), 200000);
    // "I have ₹500": fewest open boxes that make it exactly.
    const all = CH.boxValues(lakh).map((paise, i) => ({ i, paise }));
    assert.deepEqual(CH.pickBoxes(all, 50000), { boxes: [24], paise: 50000, exact: true });
    const without500 = all.filter((b) => b.i !== 24);
    const p2 = CH.pickBoxes(without500, 50000);
    assert.equal(p2.paise, 50000);
    assert.equal(p2.boxes.length, 2);
    const odd = CH.pickBoxes(all, 51000); // ₹510 can't be made from ₹20 steps → ₹500
    assert.equal(odd.exact, false);
    assert.equal(odd.paise, 50000);
    assert.equal(CH.pickBoxes(all.slice(5), 5000).boxes.length, 0, "nothing small enough");
    // Pace: 52 weeks from 2027-01-01.
    const cfg = { ...lakh, start: "2027-01-01", end: CH.endAfterWeeks("2027-01-01", 52), accountId: null, weekday: "SU" as const, time: "19:00" };
    assert.equal(cfg.end, "2027-12-30");
    const p = CH.challengePace(cfg, 300000, "2027-01-15"); // week 3
    assert.equal(p.week, 3);
    assert.equal(p.weeks, 52);
    assert.equal(p.expectedPaise, Math.round((10100000 * 3) / 52 / 100) * 100);
    assert.ok(p.aheadPaise < 0, "behind");
    assert.equal(p.perWeekPaise, Math.ceil((10100000 - 300000) / 50 / 100) * 100);
    assert.equal(CH.challengePace(cfg, 0, "2026-12-01").week, 0, "not started yet");

    // Start one, from an account, with a Sunday reminder.
    const acc = (await (await ACRc.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA Challenge bank", kind: "bank", openingBalance: 5000 }) }))).json()).account;
    const day = local(0).date;
    const res = await CR.POST(new Request("https://x", { method: "POST", body: JSON.stringify({ name: "QA lakh challenge", count: 100, first: 20, step: 20, start: day, end: CH.endAfterWeeks(day, 52), accountId: acc.id, weekday: "SU", time: "19:00" }) }));
    assert.equal(res.status, 200);
    const sid = (await res.json()).saving.id;
    const [sv] = await db().select().from(savings).where(eq(savings.id, sid));
    assert.equal(sv.kind, "challenge");
    const [rem] = await db().select().from(reminders).where(eq(reminders.id, sv.reminderId!));
    assert.match(rem.rrule!, /FREQ=WEEKLY/);
    assert.match(rem.rrule!, /BYDAY=SU/);
    assert.match(rem.title, /tick this week's boxes/);
    assert.equal(new Date(rem.dueAt).getUTCDay() === 0 || new Date(rem.dueAt.getTime() + 5.5 * 3600e3).getUTCDay() === 0, true, "on a Sunday");
    // The agenda knows it's a challenge reminder (ticking it opens the boxes).
    const Sc = await import("../src/lib/scheduler");
    const agc = await Sc.agenda(new Date(rem.dueAt.getTime() - 1000), new Date(rem.dueAt.getTime() + 1000));
    assert.equal(agc.find((x) => x.reminderId === rem.id)?.challengeId, sid);

    // Tick ₹500 + ₹1,000 boxes → a ₹1,500 transfer from the bank into the pot.
    const bal = async () => (await MPc.listAccounts()).find((x) => x.id === acc.id)!.balancePaise;
    const tick = (body: unknown) => CB.POST(new Request("https://x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: sid }) });
    const t1 = await tick({ boxes: [24, 49] });
    assert.equal(t1.status, 200);
    assert.equal(await bal(), 500000 - 150000, "money moved out of the account");
    const g = await SVc.getSaving(sid);
    assert.deepEqual(g!.challengeStatus!.ticked, [24, 49]);
    assert.equal(g!.valuePaise, 150000);
    const tx = (await db().select().from(transactions).where(eq(transactions.accountId, acc.id))).find((t) => t.type === "transfer");
    assert.ok(tx, "a transfer, not spending");
    // This week's reminder is ticked off, and its notes show the new numbers.
    const [rem2] = await db().select().from(reminders).where(eq(reminders.id, sv.reminderId!));
    assert.ok(rem2.dueAt.getTime() > rem.dueAt.getTime() || (await db().select().from(completions).where(eq(completions.reminderId, rem.id))).length > 0, "this week ticked");
    assert.match(rem2.notes!, /₹1,500 of ₹1,01,000/);
    assert.match(rem2.notes!, /98 boxes left/);
    // Same box twice → refused; a box that doesn't exist → refused.
    assert.equal((await tick({ boxes: [24] })).status, 400);
    assert.equal((await tick({ boxes: [100] })).status, 400);
    // Not from an account: just the pot.
    assert.equal((await tick({ boxes: [0], accountId: null })).status, 200);
    assert.equal(await bal(), 350000);
    // Home summary.
    const mine = (await SVc.challengeSummaries()).find((x) => x.id === sid)!;
    assert.equal(mine.ticked.length, 3);
    assert.equal(mine.pace.savedPaise, 152000);
    // Removing a deposit unticks its boxes and gives the money back to the account.
    const dep = g!.entries.find((e) => e.boxes?.includes(24))!;
    await SVc.deleteEntry(dep.id);
    assert.deepEqual((await SVc.getSaving(sid))!.challengeStatus!.ticked, [0]);
    assert.equal(await bal(), 500000);
    // One Undo of a tick puts everything back.
    const t3 = await tick({ boxes: [99] });
    await Uc.undoActivity(t3.headers.get("x-undo-id")!);
    assert.deepEqual((await SVc.getSaving(sid))!.challengeStatus!.ticked, [0]);
    assert.equal(await bal(), 500000);
    // Settings: change the reminder day; box sizes are locked once ticked.
    const patch = (body: Record<string, unknown>) => CB.PATCH(new Request("https://x", { method: "PATCH", body: JSON.stringify({ name: "QA lakh challenge", count: 100, first: 20, step: 20, start: day, end: CH.endAfterWeeks(day, 52), accountId: acc.id, weekday: "SA", time: "10:00", ...body }) }), { params: Promise.resolve({ id: sid }) });
    assert.equal((await patch({})).status, 200);
    assert.match((await db().select().from(reminders).where(eq(reminders.id, sv.reminderId!)))[0].rrule!, /BYDAY=SA/);
    assert.equal((await patch({ first: 10 })).status, 400, "can't change box amounts after ticking");
    // Editing it as a plain saving doesn't drop the weekly reminder.
    await SVc.updateSaving(sid, { name: "QA lakh challenge", kind: "challenge" });
    assert.ok((await db().select().from(savings).where(eq(savings.id, sid)))[0].reminderId, "reminder kept");
    // Deleting the challenge removes its reminder too.
    await SVc.deleteSaving(sid);
    assert.equal((await db().select().from(reminders).where(eq(reminders.id, sv.reminderId!))).length, 0);
  }

  // ---------------------------------------------------------------- Several challenges, and a daily 365-day one
  {
    const CH = await import("../src/lib/challenge");
    const SVc = await import("../src/lib/savings");
    const { savings } = await import("../src/db");
    const day = local(0).date;
    assert.equal(CH.challengeTotal({ count: 365, firstPaise: 100, stepPaise: 100 }), 6679500, "₹1 … ₹365 = ₹66,795");
    assert.equal(CH.endAfterWeeks("2027-01-01", 365, "day"), "2027-12-31");
    const daily = { count: 365, firstPaise: 100, stepPaise: 100, start: "2027-01-01", end: "2027-12-31", accountId: null, weekday: "SU" as const, time: "21:00", every: "day" as const };
    const pd = CH.challengePace(daily, 0, "2027-01-10");
    assert.equal(pd.weeks, 365);
    assert.equal(pd.week, 10, "day 10");
    assert.equal(pd.every, "day");
    // Two running at once, each with its own reminder.
    const a = await SVc.createChallenge({ name: "QA two A", count: 100, first: 20, step: 20, start: day, end: CH.endAfterWeeks(day, 52), weekday: "SU", time: "19:00", every: "week" });
    const b = await SVc.createChallenge({ name: "QA two B 365", count: 365, first: 1, step: 1, start: day, end: CH.endAfterWeeks(day, 365, "day"), weekday: "SU", time: "21:00", every: "day" });
    const [ra] = await db().select().from(reminders).where(eq(reminders.id, (await db().select().from(savings).where(eq(savings.id, a.id)))[0].reminderId!));
    const [rb] = await db().select().from(reminders).where(eq(reminders.id, (await db().select().from(savings).where(eq(savings.id, b.id)))[0].reminderId!));
    assert.notEqual(ra.id, rb.id);
    assert.match(ra.rrule!, /FREQ=WEEKLY/);
    assert.match(rb.rrule!, /FREQ=DAILY/);
    assert.match(rb.title, /today's boxes/);
    const sums = await SVc.challengeSummaries();
    assert.ok(sums.some((x) => x.id === a.id) && sums.some((x) => x.id === b.id), "both on Home");
    await SVc.tickBoxes(b.id, [0, 1, 2]);
    assert.deepEqual((await SVc.getSaving(b.id))!.challengeStatus!.ticked, [0, 1, 2]);
    assert.deepEqual((await SVc.getSaving(a.id))!.challengeStatus!.ticked, [], "the other one is untouched");
    assert.equal((await SVc.getSaving(b.id))!.valuePaise, 600);
  }

  // ---------------------------------------------------------------- Cash account added once
  {
    const MPk = await import("../src/lib/moneyplus");
    const { accounts: accT } = await import("../src/db");
    const list1 = await MPk.listAccounts();
    const cash = list1.filter((a) => a.kind === "cash");
    assert.ok(cash.length >= 1, "a Cash account is there once you have accounts");
    // Archive every cash account: it isn't added back.
    for (const c of cash) await db().update(accT).set({ archived: true }).where(eq(accT.id, c.id));
    assert.equal((await MPk.listAccounts()).filter((a) => a.kind === "cash").length, 0, "stays gone after you remove it");
    for (const c of cash) await db().update(accT).set({ archived: false }).where(eq(accT.id, c.id));
  }

  console.log(`\n✓ all checks passed (${sent.length} emails captured)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
