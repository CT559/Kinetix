# Multi-Currency Agentic Payment Layer — Integration Guide

## Tổng quan kiến trúc

```
┌─────────────────────────────────────────────────────────────────┐
│                   Agentic Payment Layer                         │
│                                                                 │
│  config/tokens.ts          ← Token registry (USDC/EURC/cirBTC) │
│  lib/circle/                                                    │
│    agent-executor.ts       ← Session keys + Circle DCW signing  │
│    multi-currency-router.ts← Route + fee engine                 │
│  services/                                                      │
│    agent-swap-service.ts   ← Orchestrator (idempotency+retry)   │
│  app/api/                                                       │
│    agent/swap/route.ts     ← HTTP endpoint for agents           │
│    webhooks/circle-extended/route.ts ← Circle event processor  │
│  scripts/                                                       │
│    keeper-bot-simulator.ts ← Standalone rebalance bot           │
└──────────────┬──────────────────────────────────────────────────┘
               │ downstream callbacks
    ┌──────────┼──────────┬──────────────┐
    ▼          ▼          ▼              ▼
 Nanopay    Stream     Veloce Yield   CoWork Space
(:3001)    (:3002)     (:3003)        (:3004)
```

---

## 1. Biến môi trường (`.env.local`)

```env
# Supabase
NEXT_PUBLIC_SUPABASE_URL=https://xxxx.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJ...

# Circle
CIRCLE_API_KEY=TEST_API_KEY:...
CIRCLE_ENTITY_SECRET=<32-byte hex secret from Circle dashboard>
CIRCLE_WALLET_SET_ID=<wallet set ID>
CIRCLE_WEBHOOK_SECRET=<shared secret for HMAC verification>

# Downstream sub-project callback URLs
NANOPAY_CALLBACK_URL=http://localhost:3001/webhooks/swap
STREAM_CALLBACK_URL=http://localhost:3002/webhooks/swap
YIELD_CALLBACK_URL=http://localhost:3003/webhooks/swap
COWORK_CALLBACK_URL=http://localhost:3004/webhooks/swap

# Keeper Bot
KEEPER_WALLET_ID=<Circle wallet ID for keeper treasury>
```

---

## 2. Database Setup

```bash
# Push schema migration to Supabase
supabase db push --file supabase/schema_update.sql
# Or paste contents into Supabase SQL editor
```

---

## 3. Cấp Session Key cho một AI Agent (Server-side)

Chỉ gọi từ server / admin route — KHÔNG expose endpoint này ra public.

```typescript
import { agentExecutor } from '@/lib/circle/agent-executor';

// Cấp session cho Nanopay agent (server admin action)
const sessionKey = await agentExecutor.createSession({
  agentId:       'nanopay-agent-prod',
  walletId:      'circle-wallet-id-for-nanopay',
  allowedTokens: ['USDC', 'EURC'],
  maxSwapUsd:    500,        // max $500 per single swap
  dailyLimitUsd: 10_000,     // max $10k/day
  ttlSeconds:    3_600,      // 1 hour session
});

// sessionKey là chuỗi hex 64 ký tự — trả về cho agent qua secure channel
// Lưu ý: sessionKey chỉ trả về MỘT LẦN, không thể lấy lại
console.log('Session key for agent:', sessionKey);
```

---

## 4. Trigger Swap từ AI Agent

### Via HTTP (khuyến nghị cho external agents)

```bash
curl -X POST https://your-domain.com/api/agent/swap \
  -H "Authorization: Bearer <session_key>" \
  -H "Content-Type: application/json" \
  -d '{
    "idempotencyKey": "nanopay-job-20240115-txn-001",
    "initiator": "nanopay",
    "fromToken": "USDC",
    "toToken": "EURC",
    "fromAmount": 250.5
  }'
```

**Response:**
```json
{
  "requestId": "550e8400-e29b-41d4-a716-446655440000",
  "success": true,
  "data": {
    "swapId": "...",
    "status": "SUBMITTED",
    "circleTransactionId": "...",
    "expectedToAmount": 231.94,
    "platformFeeAmount": 0.75,
    "agentFeeAmount": 0.25,
    "route": {
      "path": ["USDC", "EURC"],
      "confidenceScore": 92
    }
  }
}
```

### Via TypeScript SDK (internal services)

```typescript
import { agentSwapService } from '@/services/agent-swap-service';

const result = await agentSwapService.executeSwap({
  idempotencyKey: 'stream-session-42-reup',
  sessionKey:     '<keeper-session-key>',
  initiator:      'stream',
  fromToken:      'USDC',
  toToken:        'EURC',
  fromAmount:     1000,
  feeOverride: {
    platformFeeBps: 20,
    agentFee: { mode: 'fixed', value: 0.5 }, // $0.50 flat agent fee
  },
});
```

---

## 5. Idempotency Key Convention

Dùng pattern: `<initiator>-<context>-<date>-<unique-suffix>`

| Initiator | Example key |
|-----------|------------|
| nanopay   | `nanopay-user123-2024-01-15-txn-001` |
| stream    | `stream-session42-2024-01-15-epoch-1705123456` |
| yield     | `yield-rebalance-EURC-USDC-2024-01-15-1400` |
| cowork    | `cowork-agent7-task99-2024-01-15-001` |

**Quan trọng:** Cùng idempotency key gọi 2 lần → response thứ 2 trả về `status: "DUPLICATE"` và không tạo swap mới.

---

## 6. Webhook Setup (Circle Dashboard)

1. Vào Circle Developer Console → Webhooks → Create Endpoint.
2. URL: `https://your-domain.com/api/webhooks/circle-extended`
3. Events: chọn `transactions.*`, `transfers.*`
4. Copy `Signing Secret` → set vào `CIRCLE_WEBHOOK_SECRET`.

**Payload Circle gửi về (ví dụ):**
```json
{
  "clientId": "...",
  "notificationType": "transactions.outbound",
  "version": 1,
  "transaction": {
    "id": "circle-tx-abc123",
    "state": "CONFIRMED",
    "txHash": "0x...",
    "blockHeight": 12345678
  }
}
```

Webhook handler sẽ tự động:
- Cập nhật `automated_swaps.status` → `CONFIRMED` hoặc `FAILED`
- Gọi callback URL của sub-project tương ứng với JSON payload chuẩn hoá
- Ghi vào `extended_transaction_history`

---

## 7. Chạy Keeper Bot

```bash
# Cài dependencies
npm install dotenv tsx @supabase/supabase-js

# Dry run (10 cycles, 30s interval)
npx tsx scripts/keeper-bot-simulator.ts

# Production (infinite loop với PM2)
pm2 start scripts/keeper-bot-simulator.ts \
  --interpreter "npx tsx" \
  --name "keeper-bot"
```

---

## 8. Thêm Token mới

Chỉ cần thêm 1 entry vào `config/tokens.ts`:

```typescript
USDT: {
  symbol: 'USDT',
  contractAddress: '0x...',
  decimals: 6,
  minSwapAmount: 1,
  maxSwapAmount: 1_000_000,
  mockUsdPrice: 1.0,
  circleTokenId: 'arc-usdt',
  enabled: true,
},
```

Sau đó update `TOKEN_REGISTRY` type và `DIRECT_PAIRS` nếu có pool trực tiếp. Không cần sửa bất kỳ file service nào.

---

## 9. Downstream Sub-project nhận callback

Mỗi sub-project cần expose một endpoint nhận POST:

```typescript
// Ví dụ: Nanopay — app/webhooks/swap/route.ts
export async function POST(req: Request) {
  const body = await req.json();
  // body.swapId, body.txState, body.circleTxId, body.system, body.timestamp
  
  if (body.txState === 'CONFIRMED') {
    await creditUserBalance(body.swapId);
  } else if (body.txState === 'FAILED') {
    await refundUser(body.swapId);
  }
  
  return Response.json({ ok: true });
}
```

---

## 10. Observability

Tất cả log output dạng JSON (1 dòng = 1 event):

```json
{"level":"info","event":"agent_swap.submitted","ts":"2024-01-15T14:30:00Z","swapId":"...","circleTransactionId":"...","attempt":0}
{"level":"warn","event":"agent_swap.retrying","ts":"2024-01-15T14:30:01Z","swapId":"...","attempt":1,"delayMs":1500}
{"level":"error","event":"agent_swap.failed_permanently","ts":"2024-01-15T14:30:05Z","swapId":"...","error":"..."}
```

Pipe vào Datadog / Loki / CloudWatch bằng cách forward stdout.
