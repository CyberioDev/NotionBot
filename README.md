# Company Tasks → Discord

Posts updates from the Drive Minds **Company Tasks** board (on the *Online shop system* page) to Discord. Runs on GitHub Actions, no server.

**Every 10 minutes**
| Message | When |
|---|---|
| 🆕 New task | a card is added |
| 🚧 Started | Status → In progress |
| ✅ Done | Status → Done |
| ↩️ Moved to … | Status moved back |
| 👤 Reassigned | Person changes (newly assigned people get pinged, if mapped) |
| 📅 Due date changed | Due changes |
| ✏️ Updated | Name, Priority or Area changes |

Each message shows the task's Area, Priority, Person and Due (with ⚠️ overdue / today / tomorrow). Editing only a task's page content posts nothing.

**Every day at 22:00 (Seoul)** — a digest: overdue, due today, next 7 days, in progress, plus how many tasks have no due date or no owner. People with overdue / due-today tasks get pinged, if mapped.

## Setup

### 1. Notion integration
1. https://www.notion.so/profile/integrations → **New integration** → workspace **Drive Minds**, type Internal.
2. Capabilities: **Read content** + **Read user information without email** (so names show instead of "someone").
3. Copy the **Internal Integration Secret**.
4. Open **Online shop system** → `•••` (top right) → **Connections** → add the integration.

The board's database ID is already in `notify.mjs`; nothing to copy.

### 2. Discord webhook
Channel → **Edit Channel** → **Integrations** → **Webhooks** → **New Webhook** → **Copy Webhook URL**.

### 3. GitHub
1. Make a **public** repo (free unlimited Actions minutes) and push these files. Secrets, the encrypted snapshot and task data stay private; logs only show counts.
   *Private repo instead?* Change the first cron to `*/30 * * * *` to stay inside the free 2,000 min/month.
2. **Settings → Secrets and variables → Actions → Secrets**:
   - `NOTION_TOKEN` — the integration secret
   - `DISCORD_WEBHOOK_URL` — the webhook URL
3. **Actions** → *Company Tasks → Discord* → **Run workflow** (mode `watch`). The first run just takes a snapshot.
4. Move a card on the board, run it again → a message appears. Run with mode `digest` to preview the nightly summary.

### Optional variables (Settings → Secrets and variables → Actions → **Variables**)
- `DISCORD_MENTIONS` — ping people. Notion name = Discord user ID, comma-separated:
  `Temuulen Ariunbaatar=123456789012345678, Bilguudei Baljinnyam=234567890123456789`
  (Discord: Settings → Advanced → Developer Mode, then right-click a user → Copy User ID.)
- `DISCORD_USERNAME` — bot display name (default `Company Tasks`).

## If you change the board
Property names are set in the `BOARD` block at the top of `notify.mjs` (`Name`, `Status`, `Person`, `Priority`, `Due`, `Area`, and the three status names). Rename something in Notion → rename it there too.
