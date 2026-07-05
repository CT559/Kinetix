/**
 * app/api/dashboard/history/route.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * GET /api/dashboard/history?token=USDC&status=CONFIRMED&search=0xabc&page=1
 *
 * Backend cho trang /dashboard/history — query có filter trên
 * extended_transaction_history, join thủ công với automated_swaps để
 * lấy status (vì status nằm ở automated_swaps, không phải ở chính bảng
 * extended_transaction_history).
 *
 * [FIX] Trước đây route này CHỈ dùng automated_swaps.status để LỌC (WHERE),
 * nhưng không trả field đó về cho client — nên page.tsx buộc phải tự đoán
 * trạng thái từ circle_event_type (vd: "transactions.outbound" → luôn hiện
 * "Pending", kể cả khi automated_swaps.status đã là CONFIRMED thật sự).
 * → Giờ route trả kèm `swap_status` (status thật) cho mỗi row, lấy qua 1
 *   query gộp (IN) sau khi đã có danh sách automated_swap_id của trang hiện
 *   tại — không N+1 query, chỉ thêm đúng 1 round-trip DB.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../../lib/supabase-admin";

const PAGE_SIZE = 20;

interface HistoryRowOut {
  id: string;
  automated_swap_id: string | null;
  circle_event_type: string;
  circle_tx_hash: string | null;
  token_symbol: string | null;
  raw_amount: number | null;
  usd_value: number | null;
  gas_used: number | null;
  received_at: string;
  /** Trạng thái THẬT của swap (từ automated_swaps.status). null nếu orphan tx (không link swap nào). */
  swap_status: string | null;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const supabase = getSupabaseAdmin();
  const { searchParams } = new URL(req.url);

  const token = searchParams.get("token");       // 'USDC' | 'EURC' | 'cirBTC' | null
  const status = searchParams.get("status");      // 'CONFIRMED' | 'FAILED' | null
  const search = searchParams.get("search")?.trim(); // tx hash hoặc swap id
  const dateFrom = searchParams.get("from");
  const dateTo = searchParams.get("to");
  const page = Math.max(1, Number(searchParams.get("page") ?? 1));

  try {
    // ── Bước 1: lấy swap IDs khớp filter `status` từ automated_swaps trước ────
    let matchingSwapIds: string[] | null = null;
    if (status) {
      const { data: swaps, error: swapsErr } = await supabase
        .from("automated_swaps")
        .select("id")
        .eq("status", status);
      if (swapsErr) throw swapsErr;
      matchingSwapIds = (swaps ?? []).map((s) => s.id as string);

      // Nếu lọc theo status mà không swap nào khớp -> trả về rỗng luôn
      if (matchingSwapIds.length === 0) {
        return NextResponse.json({ rows: [], total: 0, page, pageSize: PAGE_SIZE });
      }
    }

    // ── Bước 2: build query chính trên extended_transaction_history ───────────
    let query = supabase
      .from("extended_transaction_history")
      .select(
        "id, automated_swap_id, circle_event_type, circle_tx_hash, token_symbol, raw_amount, usd_value, gas_used, received_at",
        { count: "exact" },
      )
      .order("received_at", { ascending: false });

    if (token) query = query.eq("token_symbol", token);
    if (matchingSwapIds) query = query.in("automated_swap_id", matchingSwapIds);
    if (search) query = query.ilike("circle_tx_hash", `%${search}%`);
    if (dateFrom) query = query.gte("received_at", dateFrom);
    if (dateTo) query = query.lte("received_at", dateTo);

    const fromIdx = (page - 1) * PAGE_SIZE;
    const toIdx = fromIdx + PAGE_SIZE - 1;
    query = query.range(fromIdx, toIdx);

    const { data, error, count } = await query;
    if (error) throw error;

    const rows = data ?? [];

    // ── Bước 3: gắn status THẬT từ automated_swaps cho từng row ────────────────
    // (chỉ query lại nếu trang hiện tại có ít nhất 1 row link tới swap)
    const swapIdsInPage = Array.from(
      new Set(rows.map((r) => r.automated_swap_id).filter((id): id is string => !!id)),
    );

    let statusMap = new Map<string, string>();
    if (swapIdsInPage.length > 0) {
      const { data: swapStatuses, error: statusErr } = await supabase
        .from("automated_swaps")
        .select("id, status")
        .in("id", swapIdsInPage);
      if (statusErr) throw statusErr;
      statusMap = new Map((swapStatuses ?? []).map((s) => [s.id as string, s.status as string]));
    }

    const rowsOut: HistoryRowOut[] = rows.map((r) => ({
      ...r,
      swap_status: r.automated_swap_id ? statusMap.get(r.automated_swap_id) ?? null : null,
    }));

    return NextResponse.json({
      rows: rowsOut,
      total: count ?? 0,
      page,
      pageSize: PAGE_SIZE,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
