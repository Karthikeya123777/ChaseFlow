# ChaseFlow

**Zero-AI accounts receivable & invoice-chasing app powered by Claude via MCP.**

Built for the Volopay Product & Tech Assignment:
- **Works from Claude:** Connect via Streamable HTTP MCP (`/mcp/:ws`) to create draft invoices, update reminder copy, and inspect receivables.
- **Human-in-the-loop editing:** Review, edit, publish, mark paid, and launch pre-filled WhatsApp follow-ups in the browser.
- **Live client surface:** Public invoice link (`/i/:id`) with a UPI payment link (`upi://pay`), page view counting (skipping common preview bots), and a payment-date commitment form.
- **No AI inside:** Zero LLM SDKs or API keys in this codebase.

---

## Local Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Set environment variables (see `.env.example`):
   ```bash
   PORT=3000
   DATABASE_URL=postgres://postgres:postgres@localhost:5432/chaseflow
   ```
3. Start the server:
   ```bash
   npm start
   ```

---

## Fast Cloud Deploy (Render + Neon / Render Postgres)

1. Push `chaseflow/` to a GitHub repository.
2. Create a free Postgres database (e.g., **Neon** or **Render PostgreSQL**) and copy its connection string.
3. Deploy a new **Web Service** on **Render** (or **Railway**):
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
   - **Environment Variable:** `DATABASE_URL=<your-postgres-url>`
4. Open your deployed URL, click **Create my test workspace**, and copy your private MCP URL (`https://<your-app>/mcp/<32-hex-chars>`).

---

## Connecting to Claude (for Reviewers & Demo)

### Option A: Claude Web / Mobile (Custom Connector)
1. Open **Claude** → **Settings** → **Connectors** → **Add custom connector**.
2. Paste your workspace MCP URL: `https://<your-app>/mcp/<workspace-id>`.
3. Open a new Claude chat and try:
   - *"Check my invoices in ChaseFlow and tell me who I should chase today and why."*
   - *"Create an invoice #INV-109 for Orion Tech, INR 38,000, due 2026-12-18, UPI demo@invalid, from Your Studio, with polite, firm, and final WhatsApp reminders."*

### Option B: Claude Desktop (`claude_desktop_config.json`)
If using Claude Desktop via `mcp-remote`:
```json
{
  "mcpServers": {
    "chaseflow": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<your-app>/mcp/<workspace-id>"]
    }
  }
}
```
