# 🚀 Kinetix Telegram Bot — Complete Integration Guide

## Overview

This guide walks you through deploying the Telegram Bot + Token Contract Mapping system.

**Architecture:**
```
Telegram User
    ↓ /swap 1 USDC to cirBTC
Telegram Bot (telegram-bot.ts)
    ├─ Parse command
    ├─ Check quota (agent_sessions)
    ├─ Create PENDING record (automated_swaps)
    └─ Call Circle SDK via API
              ↓
Circle API (Arc Testnet)
    └─ Execute swap on-chain
              ↓
Circle Webhook
    ├─ Detect token from contract (NEW)
    ├─ Find swap record (automated_swaps)
    ├─ Update status → CONFIRMED
    ├─ Record in history (extended_transaction_history)
    └─ Update session quota (agent_sessions)
              ↓
Dashboard (/dashboard/history)
    └─ Volume % updates automatically
```

---

## Step 1: Environment Setup

### **1.1 Create Bot Token (BotFather)**

See `TELEGRAM_SETUP.md` for detailed instructions.

Example `.env.local` additions:

```bash
# Telegram Bot
TELEGRAM_BOT_TOKEN=7923456789:AAE-Xxxxxxxxxxx_xxxxxxxxxxxxxxxx
TELEGRAM_BOT_USERNAME=kinetix_arc_testnet_bot

# Arc Testnet Token Contracts (NEW)
ARC_USDC_CONTRACT=0x3600000000000000000000000000000000000000
ARC_EURC_CONTRACT=0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a
ARC_CIRBTC_CONTRACT=0xf0C4a4CE82A5746AbAAd9425360Ab04fbBA432BF

# Bot Configuration
AGENT_SESSION_KEY=sk_arc_telegram_bot_session_001
AGENT_ID=kinetix-telegram-bot
AGENT_WALLET_ID=wallet-arc-testnet-001

# Circle Webhook (for testing)
CIRCLE_WEBHOOK_SECRET=your_webhook_secret_from_circle_dashboard
TESTNET_MODE=true
```

### **1.2 Verify Environment**

```bash
# Check .env.local has all variables
grep -E "TELEGRAM|USDC|EURC|cirBTC|AGENT_" .env.local
```

Should show all values set.

---

## Step 2: File Placement

### **2.1 Copy Files to Project**

```bash
# Token configuration
cp lib_config_tokens-arc.ts lib/config/tokens-arc.ts

# Telegram bot
cp app_agent_telegram-bot.ts app/agent/telegram-bot.ts

# Updated webhook
cp app_api_webhooks_circle_route.ts app/api/webhooks/circle/route.ts
```

### **2.2 Verify Directory Structure**

```
app/
├── agent/
│   └── telegram-bot.ts          ← NEW
├── api/
│   ├── agent/
│   │   └── swap/route.ts
│   └── webhooks/
│       └── circle/
│           └── route.ts         ← UPDATED
│
lib/
└── config/
    ├── tokens.ts                ← OLD (keep for compatibility)
    └── tokens-arc.ts            ← NEW
```

---

## Step 3: Install Dependencies

### **3.1 Bot Library**

```bash
npm install telegraf
```

### **3.2 Verify All Dependencies**

```bash
npm list telegraf @supabase/supabase-js uuid zod
```

Should show versions for all.

---

## Step 4: Database Setup

### **4.1 Create Telegram Bot Session (ONE TIME)**

Run this in Supabase Console → SQL Editor:

```sql
-- Create bot session with daily quota
INSERT INTO agent_sessions (
  agent_id,
  wallet_id,
  session_key,
  allowed_tokens,
  max_swap_usd,
  daily_limit_usd,
  expires_at,
  revoked,
  metadata
) VALUES (
  'kinetix-telegram-bot',
  'wallet-arc-testnet-001',
  'sk_arc_telegram_bot_session_001',
  ARRAY['USDC', 'EURC', 'cirBTC'],
  1000,           -- $1000 max per swap
  10000,          -- $10,000 daily limit
  NOW() + INTERVAL '1 year',
  false,
  '{"type": "telegram_bot", "description": "Official Telegram Bot for Kinetix"}'::jsonb
);

-- Verify it was created
SELECT id, agent_id, session_key, used_today_usd, daily_limit_usd 
FROM agent_sessions 
WHERE agent_id = 'kinetix-telegram-bot';
```

**Expected output:**
```
id                  | agent_id                | session_key                          | used_today_usd | daily_limit_usd
11111111-1111-...  | kinetix-telegram-bot    | sk_arc_telegram_bot_session_001     | 0              | 10000
```

### **4.2 Verify Agent Swap Endpoint**

Your bot calls: `http://localhost:3001/api/agent/swap` with header `X-Session-Key: sk_arc_telegram_bot_session_001`

Test manually:

```powershell
$headers = @{
  "X-Session-Key" = "sk_arc_telegram_bot_session_001"
  "Content-Type" = "application/json"
}

$body = @{
  fromToken = "USDC"
  toToken = "EURC"
  fromAmount = 1
  idempotencyKey = "test_from_telegram"
  initiator = "telegram"
} | ConvertTo-Json

Invoke-RestMethod -Uri "http://localhost:3001/api/agent/swap" `
  -Method Post `
  -Headers $headers `
  -Body $body
```

Should return 200 OK with swapId.

---

## Step 5: Start the Bot

### **5.1 Create Bot Launcher**

Create `scripts/start-bot.ts`:

```typescript
import { launchTelegramBot } from '../app/agent/telegram-bot';

launchTelegramBot()
  .catch(error => {
    console.error('Bot failed to start:', error);
    process.exit(1);
  });
```

### **5.2 Add npm Script**

Update `package.json`:

```json
{
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "start": "next start",
    "bot": "node -r esbuild-register scripts/start-bot.ts",
    "bot:prod": "NODE_ENV=production npm run bot"
  }
}
```

### **5.3 Run Bot (Development)**

**Terminal 1 - Next.js App:**
```bash
npm run dev
```

**Terminal 2 - Telegram Bot:**
```bash
npm run bot
```

Watch for output:
```
[BOT:LAUNCH] ℹ️  Starting Telegram bot...
[BOT:LAUNCH] ✅ Bot connected: @kinetix_arc_testnet_bot
[BOT:LAUNCH] ✅ Bot polling started
```

---

## Step 6: Test the Bot

### **6.1 Open Telegram**

Find: `@kinetix_arc_testnet_bot`

### **6.2 Send Commands**

```
/start
→ Bot responds with welcome message

/help
→ Shows all available commands

/quota
→ Shows daily limit usage

/swap 1 USDC to cirBTC
→ Bot processes swap
→ Returns swapId + status

/history
→ Shows recent transactions
```

### **6.3 Expected Responses**

**For /swap:**
```
⏳ Processing your swap...
[seconds pass...]
✅ Swap Submitted Successfully

From: 1.00 🇺🇸 USDC
To: ~0.93 🪙 cirBTC
Fee: $0.0030

TX Hash: 0x123456789abc...
Status: ⏳ Processing
```

### **6.4 Verify Database**

Check that swap record was created:

```sql
SELECT id, from_token, to_token, from_amount, status, created_at
FROM automated_swaps
WHERE initiator = 'telegram'
ORDER BY created_at DESC
LIMIT 1;
```

Should show:
- `from_token: USDC`
- `to_token: cirBTC`
- `from_amount: 1`
- `status: PENDING`

### **6.5 Simulate Circle Webhook**

After a swap is submitted, simulate Circle webhook:

```bash
curl -X POST http://localhost:3001/api/webhooks/circle \
  -H "Content-Type: application/json" \
  -H "x-circle-signature: test" \
  -d '{
    "notificationId": "test-123",
    "data": {
      "id": "circle-tx-xxx",
      "type": "transactions.outbound",
      "attributes": {
        "status": "confirmed",
        "transactionHash": "0xabcd1234...",
        "blockHeight": 12345,
        "createDate": "'$(date -u +'%Y-%m-%dT%H:%M:%SZ')'",
        "updateDate": "'$(date -u +'%Y-%m-%dT%H:%M:%SZ')'",
        "amount": {
          "amount": "1.00",
          "currency": "USDC"
        },
        "tokenAddress": "0x3600000000000000000000000000000000000000"
      }
    }
  }'
```

### **6.6 Check Status Update**

```sql
SELECT id, status, updated_at, metadata
FROM automated_swaps
WHERE initiator = 'telegram'
ORDER BY created_at DESC
LIMIT 1;
```

Should show:
- `status: CONFIRMED`
- `metadata.token_detected: USDC`

### **6.7 Check Dashboard**

Go to `/dashboard/history` → should see transaction logged with:
- Token: USDC
- Amount: 1.0
- Status: ✅ Confirmed

Go to Bot Configuration → Volume % should increase!

---

## Step 7: Production Deployment

### **7.1 Webhook Setup (Instead of Polling)**

Instead of polling, use Telegram webhook:

Create `app/api/telegram-webhook/route.ts`:

```typescript
import { NextRequest, NextResponse } from 'next/server';
import { handleTelegramWebhook } from '../../agent/telegram-bot';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    await handleTelegramWebhook(body);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Webhook error:', error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
```

Set webhook with Telegram:

```bash
curl -X POST https://api.telegram.org/bot{TOKEN}/setWebhook \
  -H "Content-Type: application/json" \
  -d '{"url": "https://your-domain.com/api/telegram-webhook"}'
```

### **7.2 Environment for Production**

```bash
# .env.production.local
NODE_ENV=production
TESTNET_MODE=false

# Telegram
TELEGRAM_BOT_TOKEN=...
TELEGRAM_BOT_WEBHOOK_URL=https://your-domain.com/api/telegram-webhook

# Circle
CIRCLE_WEBHOOK_SECRET=...
CIRCLE_BLOCKCHAIN=ARC-TESTNET

# Supabase
NEXT_PUBLIC_SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
```

### **7.3 Deploy**

```bash
# Build
npm run build

# Start bot + app
npm start &
npm run bot:prod &
```

---

## Troubleshooting

### **Bot Not Responding**

Check:
1. `TELEGRAM_BOT_TOKEN` is correct
2. Bot polling started (look for "Bot polling started" log)
3. No errors in bot console

### **Swap Not Creating Record**

Check:
1. Agent session exists: `SELECT * FROM agent_sessions WHERE agent_id = 'kinetix-telegram-bot'`
2. Session not expired: `expires_at > NOW()`
3. Session not revoked: `revoked = false`
4. API endpoint responding: `curl http://localhost:3001/api/agent/swap -X POST`

### **Webhook Not Detecting Token**

Check:
1. `tokenAddress` in Circle webhook payload
2. Contract address matches one of:
   - `0x3600000000000000000000000000000000000000` (USDC)
   - `0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a` (EURC)
   - `0xf0C4a4CE82A5746AbAAd9425360Ab04fbBA432BF` (cirBTC)

### **Volume % Not Updating**

Check:
1. Swap status updated to CONFIRMED
2. Session usage recorded: `SELECT used_today_usd FROM agent_sessions WHERE agent_id = 'kinetix-telegram-bot'`
3. Dashboard fetching data (check browser console)

---

## Files Summary

| File | Purpose |
|------|---------|
| `lib/config/tokens-arc.ts` | Token contracts & utilities |
| `app/agent/telegram-bot.ts` | Bot commands & handlers |
| `app/api/webhooks/circle/route.ts` | Webhook + contract detection |
| `.env.local` | Configuration & secrets |

---

## Next Steps

1. ✅ Deploy bot to Arc Testnet
2. ✅ Test all commands
3. → Add multi-hop routing (USDC → EURC → cirBTC)
4. → Add native gas fee handling
5. → Build advanced features (limit orders, DCA, etc.)

---

**Status:** ✅ Ready for Production  
**Testing:** Follow Step 6  
**Support:** Check Troubleshooting section
