// Supabase Edge Function: ccdc-api
// Verify HMAC token (do ccdc-login phát) rồi dispatch theo `action`.
// Payload chuẩn: { action, token, payload }
//
// Deploy:
//   supabase functions deploy ccdc-api --no-verify-jwt --project-ref nrfxymnfmjhbsgpipvkb

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

const enc = new TextEncoder();

function b64urlDecode(s: string) {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64url(bytes: Uint8Array) {
  const s = btoa(String.fromCharCode(...bytes));
  return s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret: string, msg: string) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return new Uint8Array(sig);
}

type Session = {
  username: string;
  ho_ten: string;
  role: string;
  mien: string;
  bu: string;
  scope: string;
  exp: number;
};

// So sánh constant-time để không lộ chữ ký qua thời gian phản hồi.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyToken(token: string, secret: string): Promise<Session | null> {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [p, sig] = token.split(".");
  const expected = b64url(await hmac(secret, p));
  if (!timingSafeEqual(expected, sig)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p))) as Session;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// ─── Permission ──────────────────────────────────────────────────────────
const MIEN_NORM: Record<string, string> = {
  MB: "Miền Bắc", MN: "Miền Nam", MT: "Miền Trung",
  "Miền Bắc": "Miền Bắc", "Miền Nam": "Miền Nam", "Miền Trung": "Miền Trung",
};

type Permission = {
  canWrite: boolean;
  canUpload: boolean; // upload snapshot ký gửi (admin; PM trong phạm vi nhóm SP của mình)
  uploadNhomSP: string[] | null; // nhóm SP được upload, null = mọi nhóm
  filterMien: string[] | null;
  filterNhomSP: string[] | null;
};

// users.mien có thể là nhiều miền "MB, MT" (area_manager). BOTH/ALL/rỗng = không giới hạn miền.
function mienList(raw: string): string[] | null {
  const list = String(raw || "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  if (!list.length || list.some((m) => m.toUpperCase() === "BOTH" || m.toUpperCase() === "ALL")) return null;
  return [...new Set(list.map((m) => MIEN_NORM[m] ?? m))];
}

function getPermission(session: Session): Permission {
  const role = (session.role || "").toLowerCase();
  switch (role) {
    case "admin":   return { canWrite: true,  canUpload: true,  uploadNhomSP: null, filterMien: null, filterNhomSP: null };
    case "manager": return { canWrite: false, canUpload: false, uploadNhomSP: null, filterMien: null, filterNhomSP: null };
    // shared.users.role = "product_manager"; scope = các nhóm SP phụ trách, cách nhau dấu phẩy.
    // Xem vẫn mọi nhóm SP như trước; chỉ upload trong scope.
    case "pm":
    case "product_manager": {
      const scopes = (session.scope || "").split(",").map(s => s.trim()).filter(Boolean);
      return { canWrite: false, canUpload: true, uploadNhomSP: scopes.length ? scopes : null,
        filterMien: mienList(session.mien), filterNhomSP: null };
    }
    default: {
      return { canWrite: false, canUpload: false, uploadNhomSP: null, filterMien: mienList(session.mien), filterNhomSP: null };
    }
  }
}

// Miền user chọn trên bộ lọc, giao với miền được phép. null = mọi miền.
function mienScope(perm: Permission, requested: unknown): string[] | null {
  const req = (Array.isArray(requested) ? requested : requested ? [requested] : []).map(String).filter(Boolean);
  if (!req.length) return perm.filterMien;
  return perm.filterMien ? req.filter((m) => perm.filterMien!.includes(m)) : req;
}

// ─── Utils ───────────────────────────────────────────────────────────────
// Escape ký tự phá vỡ cú pháp .or() của PostgREST khi ghép chuỗi search.
function sanitizeSearch(s: string): string {
  return String(s ?? "").replace(/[,()\\%]/g, " ").trim();
}

// PostgREST cắt mỗi response ở max_rows (mặc định 1000) → đọc theo trang. build() phải có order ổn định.
async function fetchAll(build: (from: number, to: number) => any): Promise<any[]> {
  const PAGE = 1000;
  const out: any[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) return out;
  }
}

// Đọc qua view v_snapshot_items: có thêm nguyên giá, số tháng đã khấu hao, GTCL tại kỳ snapshot
const SNAP_ITEM_COLS = "id, ma_bv, ten_bv, ma_bravo, ma_ncc, ten_ccdc, serial, dvt, so_luong, ngay_ky_gui, ktv_phu_trach, note, mien, " +
  "ngay_dat, chi_phi_khau_hao, so_nam_khau_hao, nguyen_gia, thang_da_kh, gtcl, phan_loai";

function fetchSnapshotItems(admin: SupabaseClient, snapshotIds: number[], filterMien: string[] | null) {
  return fetchAll((from, to) => {
    let q = admin.schema("app_ccdc").from("v_snapshot_items")
      .select("snapshot_id, " + SNAP_ITEM_COLS).in("snapshot_id", snapshotIds);
    if (filterMien) q = q.in("mien", filterMien);
    return q.order("id").range(from, to);
  });
}

// So 2 snapshot cùng nhóm SP:
//   có serial → định danh (ma_bravo, serial); không mã Bravo (bộ CCDC) → định danh theo tên bộ;
//   có mã Bravo, không serial → so SL theo (ma_bravo × BV).
function computeDiff(oldRows: any[], newRows: any[]) {
  const norm = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const bvKey = (r: any) => norm(r.ma_bv || r.ten_bv);
  const identity = (r: any) =>
    r.serial ? `S|${norm(r.ma_bravo)}|${norm(r.serial)}`
    : !r.ma_bravo ? `N|${norm(r.ten_ccdc)}`
    : null;

  const index = (rows: any[]) => {
    const byId = new Map<string, any[]>();
    const byQty = new Map<string, { row: any; sl: number }>();
    for (const r of rows) {
      const k = identity(r);
      if (k) {
        if (!byId.has(k)) byId.set(k, []);
        byId.get(k)!.push(r);
      } else {
        const qk = `${norm(r.ma_bravo)}|${bvKey(r)}`;
        const cur = byQty.get(qk);
        if (cur) cur.sl += Number(r.so_luong ?? 0);
        else byQty.set(qk, { row: r, sl: Number(r.so_luong ?? 0) });
      }
    }
    return { byId, byQty };
  };
  const A = index(oldRows), B = index(newRows);

  const added: any[] = [], removed: any[] = [], moved: any[] = [];
  for (const k of new Set([...A.byId.keys(), ...B.byId.keys()])) {
    const olds = A.byId.get(k) ?? [], news = B.byId.get(k) ?? [];
    for (let i = 0; i < Math.max(olds.length, news.length); i++) {
      const o = olds[i], nw = news[i];
      if (o && !nw) removed.push(o);
      else if (!o && nw) added.push(nw);
      else if (bvKey(o) !== bvKey(nw))
        moved.push({ ...nw, tu_ma_bv: o.ma_bv, tu_ten_bv: o.ten_bv, tu_ktv: o.ktv_phu_trach, tu_mien: o.mien });
    }
  }
  for (const k of new Set([...A.byQty.keys(), ...B.byQty.keys()])) {
    const o = A.byQty.get(k), nw = B.byQty.get(k);
    const d = (nw?.sl ?? 0) - (o?.sl ?? 0);
    if (d > 0) added.push({ ...nw!.row, so_luong: d });
    else if (d < 0) removed.push({ ...o!.row, so_luong: -d });
  }
  return { added, removed, moved };
}

const sumSl = (rows: any[]) => rows.reduce((s: number, r: any) => s + Number(r.so_luong ?? 0), 0);

function fyOf(d: Date) {
  const m = d.getUTCMonth() + 1;
  return m >= 4 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

// ─── Action dispatch ─────────────────────────────────────────────────────
async function handleAction(
  action: string,
  payload: any,
  session: Session,
  admin: SupabaseClient,
) {
  const perm = getPermission(session);

  switch (action) {
    case "whoami":
      return { ok: true, user: session, permission: perm };

    // ── Danh mục CCDC/THIẾT BỊ ──────────────────────────────────────────
    // params: { search?, phan_loai?: string[], page?=1, pageSize?=50 }
    // returns: { ok, rows[], total, page, pageSize }
    case "list_dm_ccdc": {
      const page = Math.max(1, Number(payload.page ?? 1));
      const pageSize = Math.min(200, Math.max(10, Number(payload.pageSize ?? 50)));
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;

      const filterPL: string[] = Array.isArray(payload.phan_loai) && payload.phan_loai.length
        ? payload.phan_loai
        : ["CCDC", "THIẾT BỊ"];
      const search = sanitizeSearch(payload.search ?? "");

      let q = admin.schema("shared").from("dm_vat_tu")
        .select("ma_bravo, ten_vat_tu, ma_ncc, bu, nhom_san_pham, san_pham, phan_loai",
                { count: "exact" })
        .in("phan_loai", filterPL);

      if (perm.filterNhomSP?.length)
        q = q.in("nhom_san_pham", perm.filterNhomSP);

      if (search) {
        const s = search.replace(/"/g, "");
        q = q.or(
          `ma_bravo.ilike.*${s}*,ten_vat_tu.ilike.*${s}*,ma_ncc.ilike.*${s}*`
        );
      }

      q = q.order("ma_bravo", { ascending: true }).range(from, to);
      const { data, count, error } = await q;
      if (error) throw new Error(error.message);

      const rows = data ?? [];
      const maList = rows.map((r: any) => r.ma_bravo).filter(Boolean);

      // Enrich: quan_ly_serial + tồn hiện tại (nếu app_ccdc đã có data)
      let ttMap = new Map<string, boolean>();
      let tonMap = new Map<string, number>();
      if (maList.length) {
        try {
          const [ttRes, tsRes] = await Promise.all([
            admin.schema("app_ccdc").from("ccdc_thuoc_tinh")
              .select("ma_bravo, quan_ly_serial").in("ma_bravo", maList),
            admin.schema("app_ccdc").from("tai_san")
              .select("ma_bravo, so_luong")
              .in("ma_bravo", maList).eq("trang_thai_hd", "Active"),
          ]);
          for (const r of (ttRes.data ?? [])) ttMap.set(r.ma_bravo, r.quan_ly_serial);
          for (const r of (tsRes.data ?? [])) {
            tonMap.set(r.ma_bravo, (tonMap.get(r.ma_bravo) ?? 0) + Number(r.so_luong ?? 0));
          }
        } catch (_) { /* app_ccdc chưa deploy hoặc rỗng → skip enrich */ }
      }

      const enriched = rows.map((r: any) => ({
        ...r,
        quan_ly_serial: ttMap.get(r.ma_bravo) ?? null,
        so_luong_ton:   tonMap.get(r.ma_bravo) ?? 0,
      }));

      return { ok: true, rows: enriched, total: count ?? enriched.length, page, pageSize };
    }

    // ── Tài sản ─────────────────────────────────────────────────────────
    // params: { search?, phan_loai?, nhom_san_pham?, mien?, loai_vi_tri?, page?, pageSize? }
    case "list_tai_san": {
      const page = Math.max(1, Number(payload.page ?? 1));
      const pageSize = Math.min(1000, Math.max(10, Number(payload.pageSize ?? 50)));
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;

      let q = admin.schema("app_ccdc").from("tai_san")
        .select("id, ma_bravo, serial, vi_tri, loai_vi_tri, mien, pic, pic_id, " +
                "tinh_trang, trang_thai_hd, so_luong, nguyen_gia, ngay_mua",
                { count: "exact" })
        .eq("trang_thai_hd", "Active");

      // Miền ngoài phạm vi bị bỏ qua, quay về toàn bộ miền được phép.
      if (perm.filterMien && payload.mien && !perm.filterMien.includes(payload.mien)) payload.mien = "";
      if (payload.mien)        q = q.eq("mien", payload.mien);
      else if (perm.filterMien) q = q.in("mien", perm.filterMien);
      if (payload.loai_vi_tri) q = q.eq("loai_vi_tri", payload.loai_vi_tri);
      const search = sanitizeSearch(payload.search ?? "");
      if (search) {
        const s = search.replace(/"/g, "");
        q = q.or(`ma_bravo.ilike.*${s}*,serial.ilike.*${s}*,pic.ilike.*${s}*,pic_id.ilike.*${s}*,vi_tri.ilike.*${s}*`);
      }

      q = q.order("ma_bravo").order("id").range(from, to);
      const { data, count, error } = await q;
      if (error) throw new Error(error.message);
      const rows = data ?? [];

      const maList = [...new Set(rows.map((r: any) => r.ma_bravo).filter(Boolean))];
      let nameMap = new Map<string, { ten: string; phan_loai: string; san_pham: string; nhom_san_pham: string; ma_ncc: string }>();
      if (maList.length) {
        const dmRes = await admin.schema("shared").from("dm_vat_tu")
          .select("ma_bravo, ten_vat_tu, phan_loai, san_pham, nhom_san_pham, ma_ncc").in("ma_bravo", maList);
        for (const d of (dmRes.data ?? [])) {
          nameMap.set(d.ma_bravo, { ten: d.ten_vat_tu, phan_loai: d.phan_loai, san_pham: d.san_pham, nhom_san_pham: d.nhom_san_pham, ma_ncc: d.ma_ncc });
        }
      }
      const enriched = rows.map((r: any) => ({
        ...r,
        ten_vat_tu:     nameMap.get(r.ma_bravo)?.ten ?? null,
        phan_loai:      nameMap.get(r.ma_bravo)?.phan_loai ?? null,
        san_pham:       nameMap.get(r.ma_bravo)?.san_pham ?? null,
        nhom_san_pham:  nameMap.get(r.ma_bravo)?.nhom_san_pham ?? null,
        ma_ncc:         nameMap.get(r.ma_bravo)?.ma_ncc ?? null,
      }));
      let filtered = enriched;
      if (payload.phan_loai)
        filtered = filtered.filter((r: any) => r.phan_loai === payload.phan_loai);
      if (perm.filterNhomSP?.length)
        filtered = filtered.filter((r: any) => perm.filterNhomSP!.includes(r.nhom_san_pham));
      if (payload.nhom_san_pham)
        filtered = filtered.filter((r: any) => r.nhom_san_pham === payload.nhom_san_pham);

      return { ok: true, rows: filtered, total: count ?? filtered.length, page, pageSize };
    }

    // KPI + options + mien_counts cho màn tài sản (aggregate, không phân trang)
    case "tai_san_kpi": {
      let q = admin.schema("app_ccdc").from("tai_san")
        .select("ma_bravo, so_luong, nguyen_gia, tinh_trang, mien, loai_vi_tri")
        .eq("trang_thai_hd", "Active");

      if (payload.loai_vi_tri) q = q.eq("loai_vi_tri", payload.loai_vi_tri);
      const search = sanitizeSearch(payload.search ?? "");
      if (search) {
        const s = search.replace(/"/g, "");
        q = q.or(`ma_bravo.ilike.*${s}*,serial.ilike.*${s}*,pic.ilike.*${s}*,vi_tri.ilike.*${s}*`);
      }

      const { data, error } = await q;
      if (error) throw new Error(error.message);
      const rows = data ?? [];

      const allMa = [...new Set(rows.map((r: any) => r.ma_bravo).filter(Boolean))];
      let dmMap = new Map<string, { phan_loai: string; nhom_san_pham: string }>();
      if (allMa.length) {
        let start = 0;
        while (start < allMa.length) {
          const batch = allMa.slice(start, start + 200);
          const { data: chunk, error: e } = await admin.schema("shared").from("dm_vat_tu")
            .select("ma_bravo, phan_loai, nhom_san_pham").in("ma_bravo", batch);
          if (e) throw new Error(e.message);
          for (const d of (chunk ?? [])) {
            dmMap.set(d.ma_bravo, { phan_loai: d.phan_loai, nhom_san_pham: d.nhom_san_pham });
          }
          start += 200;
        }
      }

      const enriched = rows.map((r: any) => ({
        ...r,
        phan_loai:     dmMap.get(r.ma_bravo)?.phan_loai ?? null,
        nhom_san_pham: dmMap.get(r.ma_bravo)?.nhom_san_pham ?? null,
      }));

      let baseForOptions = enriched;
      if (payload.phan_loai)
        baseForOptions = baseForOptions.filter((r: any) => r.phan_loai === payload.phan_loai);
      if (perm.filterNhomSP?.length)
        baseForOptions = baseForOptions.filter((r: any) => perm.filterNhomSP!.includes(r.nhom_san_pham));
      const nhom_sp_options = [...new Set(
        baseForOptions.map((r: any) => r.nhom_san_pham).filter(Boolean)
      )].sort();

      let filtered = baseForOptions;
      if (payload.nhom_san_pham)
        filtered = filtered.filter((r: any) => r.nhom_san_pham === payload.nhom_san_pham);

      // Tính mien_counts trước khi lọc miền (dùng cho tabs)
      const mien_counts: Record<string, number> = {};
      for (const r of filtered) {
        const m = r.mien || "—";
        mien_counts[m] = (mien_counts[m] || 0) + Number(r.so_luong ?? 0);
      }

      // Áp dụng miền filter cho KPI
      const reqMien = payload.mien && (!perm.filterMien || perm.filterMien.includes(payload.mien)) ? payload.mien : null;
      let mienFiltered = filtered;
      if (reqMien) mienFiltered = mienFiltered.filter((r: any) => r.mien === reqMien);
      else if (perm.filterMien) mienFiltered = mienFiltered.filter((r: any) => perm.filterMien!.includes(r.mien));

      const sl = mienFiltered.reduce((s: number, r: any) => s + Number(r.so_luong ?? 0), 0);
      const gia_tri = mienFiltered.reduce((s: number, r: any) =>
        s + Number(r.so_luong ?? 0) * Number(r.nguyen_gia ?? 0), 0);
      const dangDung = mienFiltered.filter((r: any) => r.tinh_trang === "dang_dung");
      const gia_tri_dang_dung = dangDung.reduce((s: number, r: any) =>
          s + Number(r.so_luong ?? 0) * Number(r.nguyen_gia ?? 0), 0);
      const sl_dang_dung = dangDung.reduce((s: number, r: any) => s + Number(r.so_luong ?? 0), 0);

      const lvt_stats: Record<string, { sl: number; gia_tri: number }> = {};
      for (const lv of ["Kho", "Sale/KTV", "Bệnh viện"]) {
        const sub = mienFiltered.filter((r: any) => r.loai_vi_tri === lv);
        lvt_stats[lv] = {
          sl: sub.reduce((s: number, r: any) => s + Number(r.so_luong ?? 0), 0),
          gia_tri: sub.reduce((s: number, r: any) =>
            s + Number(r.so_luong ?? 0) * Number(r.nguyen_gia ?? 0), 0),
        };
      }

      return { ok: true, sl, gia_tri, gia_tri_dang_dung, sl_dang_dung, nhom_sp_options, mien_counts, lvt_stats };
    }

    // ── Giao dịch (ledger) ──────────────────────────────────────────────
    // params: { loai?, from_date?, to_date?, search?, page?, pageSize? }
    case "list_giao_dich": {
      const page = Math.max(1, Number(payload.page ?? 1));
      const pageSize = Math.min(200, Math.max(10, Number(payload.pageSize ?? 50)));
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;

      let q = admin.schema("app_ccdc").from("giao_dich")
        .select("id, ngay, loai, ma_bravo, tai_san_id, so_luong, don_gia, thanh_tien, " +
                "vi_tri_tu, vi_tri_den, pic_tu, pic_den, ghi_chu, created_at",
                { count: "exact" });

      if (payload.loai)      q = q.eq("loai", payload.loai);
      if (payload.from_date) q = q.gte("ngay", payload.from_date);
      if (payload.to_date)   q = q.lte("ngay", payload.to_date);
      const search = sanitizeSearch(payload.search ?? "");
      if (search) {
        const s = search.replace(/"/g, "");
        q = q.or(`ma_bravo.ilike.*${s}*,ghi_chu.ilike.*${s}*`);
      }

      q = q.order("ngay", { ascending: false }).order("id", { ascending: false }).range(from, to);
      const { data, count, error } = await q;
      if (error) throw new Error(error.message);
      const rows = data ?? [];

      const maList = [...new Set(rows.map((r: any) => r.ma_bravo).filter(Boolean))];
      let dmMap2 = new Map<string, { ten: string; nsp: string; ncc: string | null }>();
      if (maList.length) {
        const dmRes = await admin.schema("shared").from("dm_vat_tu")
          .select("ma_bravo, ten_vat_tu, nhom_san_pham, ma_ncc").in("ma_bravo", maList);
        for (const d of (dmRes.data ?? []))
          dmMap2.set(d.ma_bravo, { ten: d.ten_vat_tu, nsp: d.nhom_san_pham, ncc: d.ma_ncc ?? null });
      }
      let enriched = rows.map((r: any) => ({
        ...r,
        ten_vat_tu: dmMap2.get(r.ma_bravo)?.ten ?? null,
        ma_ncc: dmMap2.get(r.ma_bravo)?.ncc ?? null,
      }));

      if (perm.filterNhomSP?.length)
        enriched = enriched.filter((r: any) =>
          perm.filterNhomSP!.includes(dmMap2.get(r.ma_bravo)?.nsp || ""));

      if (perm.filterMien) {
        const tsIds = [...new Set(enriched.map((r: any) => r.tai_san_id).filter(Boolean))];
        if (tsIds.length) {
          const tsRes = await admin.schema("app_ccdc").from("tai_san")
            .select("id, mien").in("id", tsIds);
          const mienSet = new Set(
            (tsRes.data ?? []).filter((t: any) => perm.filterMien!.includes(t.mien)).map((t: any) => t.id));
          enriched = enriched.filter((r: any) => mienSet.has(r.tai_san_id));
        }
      }

      enriched.sort((a: any, b: any) => {
        const da = String(a.ngay ?? ""), db = String(b.ngay ?? "");
        if (da !== db) return da > db ? -1 : 1;
        const na = String(a.ma_ncc ?? "").toLowerCase(), nb = String(b.ma_ncc ?? "").toLowerCase();
        if (na !== nb) return na < nb ? -1 : 1;
        return 0;
      });

      return { ok: true, rows: enriched, total: count ?? enriched.length, page, pageSize };
    }

    // ── Ngân sách (CRUD) — đăng ký theo mã Bravo + SL ───────────────────

    // Dropdown options: BU, nhóm SP (filtered by BU), miền
    case "ngan_sach_options": {
      const filterBU: string | null = payload.bu || null;
      const all: any[] = [];
      let start = 0;
      while (true) {
        let q = admin.schema("shared").from("dm_vat_tu")
          .select("bu, nhom_san_pham")
          .in("phan_loai", ["CCDC", "THIẾT BỊ"]);
        if (perm.filterNhomSP?.length)
          q = q.in("nhom_san_pham", perm.filterNhomSP);
        const { data, error } = await q.range(start, start + 999);
        if (error) throw new Error(error.message);
        const rows = data ?? [];
        if (!rows.length) break;
        all.push(...rows);
        if (rows.length < 1000) break;
        start += 1000;
      }
      const bu = [...new Set(all.map((r: any) => r.bu).filter(Boolean))].sort();
      const pool = filterBU ? all.filter((r: any) => r.bu === filterBU) : all;
      const nhom_san_pham = [...new Set(pool.map((r: any) => r.nhom_san_pham).filter(Boolean))].sort();
      const mien = ["Miền Bắc", "Miền Trung", "Miền Nam"];
      return { ok: true, bu, nhom_san_pham, mien };
    }

    // Danh sách hàng hóa cho wizard thêm ngân sách (filtered by BU + nhóm SP)
    case "ngan_sach_items": {
      const { bu, nhom_san_pham, nam_tai_chinh, mien } = payload;
      if (!nhom_san_pham) return { ok: false, error: "missing_nhom_san_pham" };
      let q = admin.schema("shared").from("dm_vat_tu")
        .select("ma_bravo, ten_vat_tu, ma_ncc, nhom_san_pham, bu, don_gia_mua")
        .in("phan_loai", ["CCDC", "THIẾT BỊ"])
        .eq("nhom_san_pham", nhom_san_pham);
      if (bu) q = q.eq("bu", bu);
      if (perm.filterNhomSP?.length)
        q = q.in("nhom_san_pham", perm.filterNhomSP);
      q = q.order("ma_ncc").order("ma_bravo").limit(500);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      const items = (data ?? []).filter((r: any) => r.ma_bravo && r.ma_bravo !== "Chưa có");

      const maList = items.map((r: any) => r.ma_bravo);
      const existingMap = new Map<string, { id: number; so_luong: number; don_gia: number | null }>();
      if (maList.length && nam_tai_chinh) {
        let eq = admin.schema("app_ccdc").from("ngan_sach")
          .select("ma_bravo, so_luong, don_gia, id")
          .eq("nam_tai_chinh", Number(nam_tai_chinh))
          .in("ma_bravo", maList);
        if (mien) eq = eq.eq("mien", mien);
        else eq = eq.is("mien", null);
        const { data: existing } = await eq;
        for (const r of (existing ?? []))
          existingMap.set(r.ma_bravo, { id: r.id, so_luong: r.so_luong, don_gia: r.don_gia });
      }
      const rows = items.map((r: any) => ({
        ...r,
        existing_id: existingMap.get(r.ma_bravo)?.id ?? null,
        existing_sl: existingMap.get(r.ma_bravo)?.so_luong ?? null,
        existing_don_gia: existingMap.get(r.ma_bravo)?.don_gia ?? null,
      }));
      return { ok: true, rows };
    }

    case "list_ngan_sach": {
      let qNS = admin.schema("app_ccdc").from("v_budget_canh_bao")
        .select("*").order("fy", { ascending: false })
        .order("nhom_san_pham", { nullsFirst: true })
        .order("mien", { nullsFirst: true })
        .order("ma_ncc", { nullsFirst: true })
        .order("ma_bravo");
      if (perm.filterNhomSP?.length)
        qNS = qNS.in("nhom_san_pham", perm.filterNhomSP);
      const { data, error } = await qNS;
      if (error) throw new Error(error.message);
      return { ok: true, rows: data ?? [] };
    }

    // Lưu batch nhiều mã cùng lúc
    case "batch_upsert_ngan_sach": {
      if (!perm.canWrite) return { ok: false, error: "forbidden" };
      const { nam_tai_chinh, mien, items } = payload;
      if (!nam_tai_chinh) return { ok: false, error: "missing_nam_tai_chinh" };
      if (!Array.isArray(items) || !items.length) return { ok: false, error: "no_items" };
      const results: any[] = [];
      for (const item of items) {
        if (!item.ma_bravo || !item.so_luong || Number(item.so_luong) <= 0) continue;
        const row: any = {
          nam_tai_chinh: Number(nam_tai_chinh),
          ma_bravo: String(item.ma_bravo).trim(),
          mien: mien || null,
          so_luong: Number(item.so_luong),
          don_gia: item.don_gia != null ? Number(item.don_gia) : null,
        };
        const q = item.id
          ? admin.schema("app_ccdc").from("ngan_sach").update(row).eq("id", item.id).select().single()
          : admin.schema("app_ccdc").from("ngan_sach").insert(row).select().single();
        const { data, error } = await q;
        if (error) results.push({ ma_bravo: item.ma_bravo, error: error.message });
        else results.push({ ma_bravo: item.ma_bravo, ok: true, id: data.id });
      }
      return { ok: true, results };
    }

    // Sửa 1 dòng ngân sách (inline edit từ bảng chính)
    case "upsert_ngan_sach": {
      if (!perm.canWrite) return { ok: false, error: "forbidden" };
      const { id, nam_tai_chinh, ma_bravo, mien, so_luong, don_gia } = payload;
      if (!nam_tai_chinh) return { ok: false, error: "missing_nam_tai_chinh" };
      if (!ma_bravo) return { ok: false, error: "missing_ma_bravo" };
      if (!so_luong || Number(so_luong) <= 0) return { ok: false, error: "invalid_so_luong" };
      const row: any = {
        nam_tai_chinh: Number(nam_tai_chinh),
        ma_bravo:      String(ma_bravo).trim(),
        mien:          mien || null,
        so_luong:      Number(so_luong),
        don_gia:       don_gia != null ? Number(don_gia) : null,
      };
      const q = id
        ? admin.schema("app_ccdc").from("ngan_sach").update(row).eq("id", id).select().single()
        : admin.schema("app_ccdc").from("ngan_sach").insert(row).select().single();
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return { ok: true, row: data };
    }

    case "delete_ngan_sach": {
      if (!perm.canWrite) return { ok: false, error: "forbidden" };
      const { id, ids } = payload;
      const toDelete: number[] = Array.isArray(ids) ? ids.map(Number).filter(Boolean)
        : id ? [Number(id)] : [];
      if (!toDelete.length) return { ok: false, error: "missing_id" };
      const { error } = await admin.schema("app_ccdc").from("ngan_sach")
        .delete().in("id", toDelete);
      if (error) throw new Error(error.message);
      return { ok: true, deleted: toDelete.length };
    }

    // ── Dashboard summary ───────────────────────────────────────────────
    // KPI + gauge budget + chart mua_moi/huy theo tháng (FY hiện tại T4-T3)
    case "dashboard_summary": {
      const now = new Date();
      const y = now.getUTCFullYear();
      const m = now.getUTCMonth() + 1;
      const fy = m >= 4 ? y : y - 1;              // FY name = starting year
      const fyStart = `${fy}-04-01`;
      const fyEnd   = `${fy + 1}-04-01`;          // exclusive

      // ── Build queries with permission filters ──
      let dmQ = admin.schema("shared").from("dm_vat_tu")
        .select("phan_loai", { count: "exact", head: false })
        .in("phan_loai", ["CCDC", "THIẾT BỊ"]);
      if (perm.filterNhomSP?.length)
        dmQ = dmQ.in("nhom_san_pham", perm.filterNhomSP);

      let tsQ = admin.schema("app_ccdc").from("tai_san")
        .select("id, ma_bravo, so_luong, nguyen_gia, mien, loai_vi_tri, pic, trang_thai_hd")
        .eq("trang_thai_hd", "Active");
      if (perm.filterMien) tsQ = tsQ.in("mien", perm.filterMien);

      let budgetQ = admin.schema("app_ccdc").from("v_budget_canh_bao")
        .select("*").eq("fy", fy);
      if (perm.filterNhomSP?.length)
        budgetQ = budgetQ.in("nhom_san_pham", perm.filterNhomSP);

      const [dmCnt, tsRes, gdFyRes, recentRes, budgetRes, conLaiRes] = await Promise.all([
        dmQ,
        tsQ,
        admin.schema("app_ccdc").from("giao_dich")
          .select("ngay, loai, thanh_tien, so_luong, ma_bravo, tai_san_id")
          .in("loai", ["nhap_moi", "huy", "mat"])
          .gte("ngay", fyStart).lt("ngay", fyEnd),
        admin.schema("app_ccdc").from("giao_dich")
          .select("id, ngay, loai, ma_bravo, tai_san_id, so_luong, thanh_tien, ghi_chu")
          .order("ngay", { ascending: false }).order("id", { ascending: false }).limit(30),
        budgetQ,
        admin.schema("app_ccdc").from("v_gia_tri_con_lai").select("gia_tri_con_lai"),
      ]);

      // KPI mã
      const cntByPl: Record<string, number> = { CCDC: 0, "THIẾT BỊ": 0 };
      for (const d of (dmCnt.data ?? [])) if (d.phan_loai in cntByPl) cntByPl[d.phan_loai]++;

      // KPI tai_san — enrich with dm_vat_tu early (needed for PM filter)
      let ts = tsRes.data ?? [];
      const tsMaList = [...new Set(ts.map((r: any) => r.ma_bravo).filter(Boolean))];
      const plMap = new Map<string, string>();
      const nspMap = new Map<string, string>();
      if (tsMaList.length) {
        const plRes = await admin.schema("shared").from("dm_vat_tu")
          .select("ma_bravo, phan_loai, nhom_san_pham").in("ma_bravo", tsMaList);
        for (const d of (plRes.data ?? [])) {
          plMap.set(d.ma_bravo, d.phan_loai);
          nspMap.set(d.ma_bravo, d.nhom_san_pham);
        }
      }
      if (perm.filterNhomSP?.length)
        ts = ts.filter((r: any) => perm.filterNhomSP!.includes(nspMap.get(r.ma_bravo) || ""));

      const tong_nguyen_gia = ts.reduce((s: number, r: any) =>
        s + Number(r.so_luong ?? 0) * Number(r.nguyen_gia ?? 0), 0);
      const so_tai_san = ts.length;
      const so_luong_tong = ts.reduce((s: number, r: any) => s + Number(r.so_luong ?? 0), 0);

      // KPI YTD — post-filter giao_dich for PM/AM
      let gdFy = gdFyRes.data ?? [];
      if (perm.filterNhomSP?.length)
        gdFy = gdFy.filter((r: any) => perm.filterNhomSP!.includes(nspMap.get(r.ma_bravo) || ""));
      if (perm.filterMien) {
        const tsIdSet = new Set(ts.map((r: any) => r.id));
        gdFy = gdFy.filter((r: any) => tsIdSet.has(r.tai_san_id));
      }

      const mua_moi_ytd = gdFy.filter((r: any) => r.loai === "nhap_moi")
        .reduce((s: number, r: any) => s + Number(r.thanh_tien ?? 0), 0);
      const huy_ytd = gdFy.filter((r: any) => r.loai === "huy" || r.loai === "mat")
        .reduce((s: number, r: any) => s + Number(r.thanh_tien ?? 0), 0);
      const sl_mua_moi_ytd = gdFy.filter((r: any) => r.loai === "nhap_moi")
        .reduce((s: number, r: any) => s + Number(r.so_luong ?? 0), 0);
      const sl_huy_mat_ytd = gdFy.filter((r: any) => r.loai === "huy" || r.loai === "mat")
        .reduce((s: number, r: any) => s + Number(r.so_luong ?? 0), 0);
      const ton_dau_ky = so_luong_tong + sl_huy_mat_ytd - sl_mua_moi_ytd;

      // KPI giá trị còn lại (view — cannot filter by scope, show global)
      const tong_gia_tri_con_lai = (conLaiRes.data ?? [])
        .reduce((s: number, r: any) => s + Number(r.gia_tri_con_lai ?? 0), 0);

      // Budget cả năm FY hiện tại — aggregate theo nhóm SP cho gauge
      const budgetRaw = budgetRes.data ?? [];
      const budgetByNhom: Record<string, { nhom_san_pham: string; sl_dang_ky: number; sl_da_dung: number; da_chi: number; tien_dang_ky: number }> = {};
      for (const r of budgetRaw) {
        const k = r.nhom_san_pham || "(tất cả)";
        const agg = (budgetByNhom[k] ??= { nhom_san_pham: k, sl_dang_ky: 0, sl_da_dung: 0, da_chi: 0, tien_dang_ky: 0 });
        agg.sl_dang_ky  += Number(r.sl_dang_ky ?? 0);
        agg.sl_da_dung  += Number(r.sl_da_dung ?? 0);
        agg.da_chi      += Number(r.da_chi ?? 0);
        agg.tien_dang_ky += Number(r.sl_dang_ky ?? 0) * Number(r.don_gia_mua ?? 0);
      }
      const budget = Object.values(budgetByNhom).map(r => ({
        ...r,
        pct: r.sl_dang_ky ? Math.round(r.sl_da_dung / r.sl_dang_ky * 1000) / 10 : 0,
        trang_thai: !r.sl_dang_ky ? "OK"
          : r.sl_da_dung > r.sl_dang_ky ? "VUOT"
          : r.sl_da_dung >= r.sl_dang_ky * 0.8 ? "CANH_BAO" : "OK",
      }));
      const ngan_sach_ca_nam = budgetRaw.reduce((s: number, r: any) =>
        s + Number(r.da_chi ?? 0), 0);
      const tong_sl_dang_ky = budgetRaw.reduce((s: number, r: any) =>
        s + Number(r.sl_dang_ky ?? 0), 0);
      const tong_sl_da_dung = budgetRaw.reduce((s: number, r: any) =>
        s + Number(r.sl_da_dung ?? 0), 0);
      const tong_tien_dang_ky = budgetRaw.reduce((s: number, r: any) =>
        s + Number(r.sl_dang_ky ?? 0) * Number(r.don_gia_mua ?? 0), 0);

      // Chart 12 tháng FY: fill 0 nếu tháng chưa có data
      const chartMap: Record<string, { nhap_moi: number; huy: number }> = {};
      for (const r of gdFy) {
        const k = String(r.ngay).slice(0, 7);
        (chartMap[k] ??= { nhap_moi: 0, huy: 0 });
        if (r.loai === "nhap_moi") chartMap[k].nhap_moi += Number(r.thanh_tien ?? 0);
        if (r.loai === "huy")      chartMap[k].huy      += Number(r.thanh_tien ?? 0);
      }
      const chart_theo_ky: Array<{ ky: string; nhap_moi: number; huy: number }> = [];
      for (let i = 0; i < 12; i++) {
        const mm = ((3 + i) % 12) + 1;
        const yy = mm >= 4 ? fy : fy + 1;
        const k = `${yy}-${String(mm).padStart(2, "0")}`;
        chart_theo_ky.push({ ky: k, ...(chartMap[k] ?? { nhap_moi: 0, huy: 0 }) });
      }

      // Tồn theo miền → loại vị trí → PIC (cây 3 cấp)
      type TonAgg  = { sl: number; sl_ccdc: number; sl_tb: number; nguyen_gia: number };
      type TonPic  = TonAgg;
      type TonViTri = TonAgg & { pics: Record<string, TonPic> };
      type TonMien = TonAgg & { vitris: Record<string, TonViTri> };
      const newAgg = () => ({ sl: 0, sl_ccdc: 0, sl_tb: 0, nguyen_gia: 0 });
      const addAgg = (a: TonAgg, sl: number, val: number, pl: string) => {
        a.sl += sl; a.nguyen_gia += val;
        if (pl === "CCDC") a.sl_ccdc += sl;
        else if (pl === "THIẾT BỊ") a.sl_tb += sl;
      };
      const tonByMien: Record<string, TonMien> = {};
      for (const r of ts) {
        const sl  = Number(r.so_luong ?? 0);
        const val = sl * Number(r.nguyen_gia ?? 0);
        const pl  = plMap.get(r.ma_bravo) ?? "";
        const mk = r.mien || "—", vt = r.loai_vi_tri || "—", pic = r.pic || "—";
        const M = (tonByMien[mk] ??= { ...newAgg(), vitris: {} });
        addAgg(M, sl, val, pl);
        const V = (M.vitris[vt] ??= { ...newAgg(), pics: {} });
        addAgg(V, sl, val, pl);
        const P = (V.pics[pic] ??= newAgg());
        addAgg(P, sl, val, pl);
      }
      const bySl = (a: any, b: any) => b.sl - a.sl;
      const pickAgg = (x: TonAgg) => ({ sl: x.sl, sl_ccdc: x.sl_ccdc, sl_tb: x.sl_tb, nguyen_gia: x.nguyen_gia });

      // GD gần nhất + enrich tên + scope filter
      let recent = recentRes.data ?? [];
      if (perm.filterNhomSP?.length)
        recent = recent.filter((r: any) => perm.filterNhomSP!.includes(nspMap.get(r.ma_bravo) || ""));
      if (perm.filterMien) {
        const tsIdSet2 = new Set(ts.map((r: any) => r.id));
        recent = recent.filter((r: any) => tsIdSet2.has(r.tai_san_id));
      }
      recent = recent.slice(0, 10);

      const maList = [...new Set(recent.map((r: any) => r.ma_bravo).filter(Boolean))];
      let nameMap = new Map<string, string>();
      if (maList.length) {
        const dmRes = await admin.schema("shared").from("dm_vat_tu")
          .select("ma_bravo, ten_vat_tu").in("ma_bravo", maList);
        for (const d of (dmRes.data ?? [])) nameMap.set(d.ma_bravo, d.ten_vat_tu);
      }
      const recent_enriched = recent.map((r: any) => ({ ...r, ten_vat_tu: nameMap.get(r.ma_bravo) ?? null }));

      return {
        ok: true, fy,
        kpi: {
          so_ma_ccdc: cntByPl["CCDC"],
          so_ma_tb:   cntByPl["THIẾT BỊ"],
          so_tai_san, so_luong_tong,
          tong_nguyen_gia, tong_gia_tri_con_lai,
          mua_moi_ytd, huy_ytd, ngan_sach_ca_nam,
          tong_sl_dang_ky, tong_sl_da_dung,
          sl_mua_moi_ytd, sl_huy_mat_ytd, ton_dau_ky,
          tong_tien_dang_ky,
        },
        ton_by_mien: Object.entries(tonByMien).map(([mien, M]) => ({
          mien, ...pickAgg(M),
          children: Object.entries(M.vitris).map(([vi_tri, V]) => ({
            vi_tri, ...pickAgg(V),
            children: Object.entries(V.pics).map(([pic, P]) => ({
              pic, ...pickAgg(P),
            })).sort(bySl),
          })).sort(bySl),
        })).sort(bySl),
        budget,
        chart_theo_ky,
        recent_giao_dich: recent_enriched,
      };
    }

    // ── Admin: sửa tài sản ─────────────────────────────────────────────
    case "update_tai_san": {
      if (!perm.canWrite) return { ok: false, error: "forbidden" };
      const { id, ...fields } = payload ?? {};
      if (!id) return { ok: false, error: "missing_id" };
      const allow = ["serial", "vi_tri", "loai_vi_tri", "mien", "pic", "pic_id",
        "tinh_trang", "trang_thai_hd", "so_luong", "nguyen_gia",
        "ngay_mua", "ghi_chu"];
      const update: Record<string, unknown> = {};
      for (const k of allow) if (k in fields) update[k] = fields[k];
      if (!Object.keys(update).length)
        return { ok: false, error: "no_fields_to_update" };
      update.updated_at = new Date().toISOString();
      const { data, error } = await admin.schema("app_ccdc").from("tai_san")
        .update(update).eq("id", id).select().single();
      if (error) throw new Error(error.message);
      return { ok: true, row: data };
    }

    // ── Admin: xoá tài sản (hard delete, cẩn thận!) ────────────────────
    case "delete_tai_san": {
      if (!perm.canWrite) return { ok: false, error: "forbidden" };
      const { id } = payload ?? {};
      if (!id) return { ok: false, error: "missing_id" };
      // Kiểm tra: có giao_dich nào trỏ tới không? Nếu có, block.
      const { count } = await admin.schema("app_ccdc").from("giao_dich")
        .select("id", { count: "exact", head: true }).eq("tai_san_id", id);
      if ((count || 0) > 0) return {
        ok: false, error: "has_giao_dich", details: `${count} giao dịch trỏ tới. Xoá giao dịch trước.`
      };
      const { error } = await admin.schema("app_ccdc").from("tai_san").delete().eq("id", id);
      if (error) throw new Error(error.message);
      return { ok: true };
    }

    // ── Tạo giao dịch (nhap_moi / huy / mat / dieu_chuyen) ─────────────
    // Logic split cho CCDC (so_luong > 1, thao tác 1 phần) → tách row.
    // TB (serial) luôn full operation (so_luong=1).
    case "create_giao_dich": {
      if (!perm.canWrite) return { ok: false, error: "forbidden" };
      const p = payload ?? {};
      const loai = p.loai;
      if (!["nhap_moi", "huy", "mat", "dieu_chuyen"].includes(loai))
        return { ok: false, error: "invalid_loai" };
      const app = admin.schema("app_ccdc");
      const nowDate = p.ngay || new Date().toISOString().slice(0, 10);

      // ─── Nhập mới: tạo tai_san + giao_dich ────────────────────────
      if (loai === "nhap_moi") {
        if (!p.ma_bravo) return { ok: false, error: "missing_ma_bravo" };
        const sl = Number(p.so_luong || 1);
        const dg = Number(p.don_gia || 0);
        if (sl <= 0) return { ok: false, error: "invalid_so_luong" };

        const { data: ts, error: e1 } = await app.from("tai_san").insert({
          ma_bravo:      p.ma_bravo,
          serial:        p.serial      || null,
          vi_tri:        p.vi_tri      || null,
          loai_vi_tri:   p.loai_vi_tri || null,
          mien:          p.mien        || null,
          pic:           p.pic         || null,
          pic_id:        p.pic_id      || null,
          tinh_trang:   "dang_dung",
          trang_thai_hd: "Active",
          so_luong:     sl,
          nguyen_gia:   dg,
          ngay_mua:     p.ngay_mua || nowDate,
          ghi_chu:      p.ghi_chu || null,
        }).select().single();
        if (e1) throw new Error(e1.message);

        const { error: e2 } = await app.from("giao_dich").insert({
          ngay: nowDate, loai: "nhap_moi", ma_bravo: p.ma_bravo,
          tai_san_id: ts.id, so_luong: sl, don_gia: dg,
          ghi_chu: p.ghi_chu || null,
        });
        if (e2) throw new Error(e2.message);
        return { ok: true, tai_san_id: ts.id };
      }

      // ─── Huỷ / Mất / Điều chuyển: cần tai_san_id nguồn ────────────
      if (!p.tai_san_id) return { ok: false, error: "missing_tai_san_id" };
      const qty = Number(p.so_luong || 0);
      if (qty <= 0) return { ok: false, error: "invalid_so_luong" };

      const { data: source, error: eSrc } = await app.from("tai_san")
        .select("*").eq("id", p.tai_san_id).single();
      if (eSrc || !source) return { ok: false, error: "tai_san_not_found" };
      if (qty > Number(source.so_luong)) return { ok: false, error: "so_luong_exceeds_ton" };

      const isFull = qty === Number(source.so_luong);
      const isSerial = !!source.serial;
      if (isSerial && !isFull) return { ok: false, error: "tb_serial_khong_the_split" };

      let target_id: number;

      if (loai === "huy" || loai === "mat") {
        const tt_new = loai === "mat" ? "mat" : (p.tinh_trang_dich || "hong");
        if (isFull) {
          const { error: eU } = await app.from("tai_san").update({
            tinh_trang: tt_new, trang_thai_hd: "Inactive",
            updated_at: new Date().toISOString(),
          }).eq("id", source.id);
          if (eU) throw new Error(eU.message);
          target_id = source.id;
        } else {
          // Split: giảm SL nguồn + tạo row mới (Inactive, tinh_trang mới)
          const { error: eD } = await app.from("tai_san").update({
            so_luong: Number(source.so_luong) - qty,
            updated_at: new Date().toISOString(),
          }).eq("id", source.id);
          if (eD) throw new Error(eD.message);
          const { data: nr, error: eN } = await app.from("tai_san").insert({
            ma_bravo: source.ma_bravo, serial: null,
            vi_tri: source.vi_tri, loai_vi_tri: source.loai_vi_tri,
            mien: source.mien, pic: source.pic,
            tinh_trang: tt_new, trang_thai_hd: "Inactive",
            so_luong: qty, nguyen_gia: source.nguyen_gia,
            ngay_mua: source.ngay_mua, ghi_chu: p.ghi_chu || null,
          }).select().single();
          if (eN) throw new Error(eN.message);
          target_id = nr.id;
        }
        const { error: eG } = await app.from("giao_dich").insert({
          ngay: nowDate, loai, ma_bravo: source.ma_bravo,
          tai_san_id: target_id, so_luong: qty,
          don_gia: Number(source.nguyen_gia),
          ghi_chu: p.ghi_chu || null,
        });
        if (eG) throw new Error(eG.message);
        return { ok: true, tai_san_id: target_id };
      }

      // ─── Điều chuyển ──────────────────────────────────────────────
      if (loai === "dieu_chuyen") {
        const dest = {
          loai_vi_tri: p.loai_vi_tri_den ?? source.loai_vi_tri,
          mien:        p.mien_den        ?? source.mien,
          pic:         p.pic_den         ?? null,
          pic_id:      p.pic_id_den      ?? null,
        };
        if (isFull) {
          const { error: eU } = await app.from("tai_san").update({
            ...dest, updated_at: new Date().toISOString(),
          }).eq("id", source.id);
          if (eU) throw new Error(eU.message);
          target_id = source.id;
        } else {
          const { error: eD } = await app.from("tai_san").update({
            so_luong: Number(source.so_luong) - qty,
            updated_at: new Date().toISOString(),
          }).eq("id", source.id);
          if (eD) throw new Error(eD.message);
          const { data: nr, error: eN } = await app.from("tai_san").insert({
            ma_bravo: source.ma_bravo, serial: null,
            vi_tri: source.vi_tri, // giữ nguyên (chỉ dùng cho TB legacy)
            ...dest,
            tinh_trang: source.tinh_trang, trang_thai_hd: "Active",
            so_luong: qty, nguyen_gia: source.nguyen_gia,
            ngay_mua: source.ngay_mua, ghi_chu: p.ghi_chu || null,
          }).select().single();
          if (eN) throw new Error(eN.message);
          target_id = nr.id;
        }
        // Ledger: dùng pic_id_tu/pic_id_den (giữ cột vi_tri_tu/den để backward compat)
        const { error: eG } = await app.from("giao_dich").insert({
          ngay: nowDate, loai: "dieu_chuyen", ma_bravo: source.ma_bravo,
          tai_san_id: target_id, so_luong: qty,
          don_gia: Number(source.nguyen_gia),
          vi_tri_tu:  source.pic_id, pic_tu:  source.pic,
          vi_tri_den: dest.pic_id,   pic_den: dest.pic,
          ghi_chu: p.ghi_chu || null,
        });
        if (eG) throw new Error(eG.message);
        return { ok: true, tai_san_id: target_id };
      }

      return { ok: false, error: "unsupported_loai" };
    }

    // ── Snapshot ký gửi ────────────────────────────────────────────────
    // Full replace 1 snapshot (nhóm SP × tháng). params: { nhom_san_pham, ky_cap_nhat, nguon_file?, ghi_chu?, items[] }
    case "snapshot_upload": {
      if (!perm.canUpload) return { ok: false, error: "forbidden" };
      const nhom = String(payload.nhom_san_pham ?? "").trim();
      const ky = String(payload.ky_cap_nhat ?? "").slice(0, 10);
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (!nhom) return { ok: false, error: "missing_nhom_san_pham" };
      // PM chỉ upload nhóm SP trong phạm vi (so không phân biệt hoa/thường, như fn_nhom_chuan)
      if (perm.uploadNhomSP && !perm.uploadNhomSP.some((s) => s.toLowerCase() === nhom.toLowerCase())) {
        return { ok: false, error: "Nhóm SP \"" + nhom + "\" không thuộc phạm vi quản lý của bạn" };
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ky)) return { ok: false, error: "invalid_ky_cap_nhat" };
      if (!items.length) return { ok: false, error: "no_items" };
      if (items.length > 10000) return { ok: false, error: "too_many_items" };

      const app = admin.schema("app_ccdc");
      const { data: snapId, error } = await app.rpc("fn_snapshot_replace", {
        p_nhom: nhom,
        p_ky: ky,
        p_nguon_file: payload.nguon_file ? String(payload.nguon_file) : null,
        p_ghi_chu: payload.ghi_chu ? String(payload.ghi_chu) : null,
        p_created_by: session.username,
        p_items: items,
      });
      if (error) throw new Error(error.message);

      // Tên nhóm SP đã được chuẩn hoá theo danh mục (fn_nhom_chuan) → trả lại để client chọn đúng nhóm
      const { data: snapRow } = await app.from("snapshots").select("nhom_san_pham").eq("id", snapId).maybeSingle();

      // Mã BV thiếu hoặc chưa khai báo địa bàn (shared.dm_dia_ban) → không lọc được theo miền
      const { data: unmapped } = await app.from("snapshot_items")
        .select("ma_bv, ten_bv").eq("snapshot_id", snapId).is("mien", null);
      const bvChuaMap = new Map<string, string>();
      for (const r of (unmapped ?? [])) {
        const k = r.ma_bv || "(không mã)";
        if (!bvChuaMap.has(k)) bvChuaMap.set(k, r.ten_bv || "");
      }
      return {
        ok: true, snapshot_id: snapId, nhom_san_pham: snapRow?.nhom_san_pham ?? nhom,
        bv_chua_map: [...bvChuaMap.entries()].map(([ma_bv, ten_bv]) => ({ ma_bv, ten_bv })),
      };
    }

    // params: { nhom_san_pham?, fiscal_year? } → snapshot headers, mới nhất trước
    case "snapshot_list": {
      let q = admin.schema("app_ccdc").from("snapshots")
        .select("id, nhom_san_pham, ky_cap_nhat, fiscal_year, nguon_file, ghi_chu, tong_sl, tong_dong, created_at, created_by")
        .order("ky_cap_nhat", { ascending: false })
        .order("nhom_san_pham");
      if (payload.nhom_san_pham) q = q.eq("nhom_san_pham", payload.nhom_san_pham);
      if (payload.fiscal_year)   q = q.eq("fiscal_year", Number(payload.fiscal_year));
      if (perm.filterNhomSP?.length) q = q.in("nhom_san_pham", perm.filterNhomSP);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return { ok: true, rows: data ?? [] };
    }

    // params: { snapshot_id, search? }
    case "snapshot_items": {
      const id = Number(payload.snapshot_id);
      if (!id) return { ok: false, error: "missing_snapshot_id" };
      const app = admin.schema("app_ccdc");
      const { data: snap } = await app.from("snapshots").select("nhom_san_pham").eq("id", id).maybeSingle();
      if (!snap) return { ok: false, error: "snapshot_not_found" };
      if (perm.filterNhomSP?.length && !perm.filterNhomSP.includes(snap.nhom_san_pham))
        return { ok: false, error: "forbidden" };

      const search = sanitizeSearch(payload.search ?? "").replace(/"/g, "");
      const mienF = mienScope(perm, payload.mien);
      const rows = await fetchAll((from, to) => {
        let q = app.from("v_snapshot_items").select(SNAP_ITEM_COLS).eq("snapshot_id", id);
        if (mienF) q = q.in("mien", mienF);
        if (search) {
          q = q.or(["ma_bv", "ten_bv", "ma_bravo", "ma_ncc", "ten_ccdc", "serial", "ktv_phu_trach"]
            .map((c) => `${c}.ilike.*${search}*`).join(","));
        }
        return q.order("ten_bv").order("ma_bravo").order("id").range(from, to);
      });
      return { ok: true, rows };
    }

    // params: { snapshot_id_old, snapshot_id_new } → { added[], removed[], moved[] }
    case "snapshot_diff": {
      const idOld = Number(payload.snapshot_id_old), idNew = Number(payload.snapshot_id_new);
      if (!idOld || !idNew) return { ok: false, error: "missing_snapshot_id" };
      const app = admin.schema("app_ccdc");
      const { data: snaps, error: eS } = await app.from("snapshots")
        .select("id, nhom_san_pham").in("id", [idOld, idNew]);
      if (eS) throw new Error(eS.message);
      if ((snaps ?? []).length !== (idOld === idNew ? 1 : 2)) return { ok: false, error: "snapshot_not_found" };
      if (new Set(snaps!.map((s: any) => s.nhom_san_pham)).size > 1)
        return { ok: false, error: "khac_nhom_san_pham" };
      if (perm.filterNhomSP?.length && !perm.filterNhomSP.includes(snaps![0].nhom_san_pham))
        return { ok: false, error: "forbidden" };

      // Đọc đủ cả 2 kỳ rồi mới lọc miền, để chiếc chuyển miền vẫn được nhận là "chuyển"
      const items = await fetchSnapshotItems(admin, [idOld, idNew], null);
      const { added, removed, moved } = computeDiff(
        items.filter((r) => r.snapshot_id === idOld),
        items.filter((r) => r.snapshot_id === idNew),
      );
      const mienF = mienScope(perm, payload.mien);
      const inScope = (r: any) => !mienF || mienF.includes(r.mien) || mienF.includes(r.tu_mien);
      const a = added.filter(inScope), rm = removed.filter(inScope), mv = moved.filter(inScope);
      return {
        ok: true, added: a, removed: rm, moved: mv,
        summary: { sl_added: sumSl(a), sl_removed: sumSl(rm), sl_moved: sumSl(mv) },
      };
    }

    // ── Dashboard ký gửi theo FY (T4–T3) ───────────────────────────────
    // Tháng M của mỗi nhóm SP = snapshot mới nhất có kỳ ≤ M (tháng chưa upload giữ số kỳ trước).
    // params: { fiscal_year? }
    case "ky_gui_dashboard": {
      const now = new Date();
      const fy = Number(payload.fiscal_year) || fyOf(now);
      const app = admin.schema("app_ccdc");

      let qS = app.from("snapshots")
        .select("id, nhom_san_pham, ky_cap_nhat, fiscal_year, tong_sl, created_at, created_by")
        .order("ky_cap_nhat");
      if (perm.filterNhomSP?.length) qS = qS.in("nhom_san_pham", perm.filterNhomSP);
      if (payload.nhom_san_pham) qS = qS.eq("nhom_san_pham", String(payload.nhom_san_pham));
      const mienF = mienScope(perm, payload.mien);
      const { data: snapsRaw, error: eS } = await qS;
      if (eS) throw new Error(eS.message);
      const snaps = snapsRaw ?? [];
      const fy_options = [...new Set([fyOf(now), ...snaps.map((s: any) => Number(s.fiscal_year))])].sort((a, b) => b - a);

      const curMonth = now.toISOString().slice(0, 7);
      const months: string[] = [];
      for (let i = 0; i < 12; i++) {
        const mm = ((3 + i) % 12) + 1;
        months.push(`${mm >= 4 ? fy : fy + 1}-${String(mm).padStart(2, "0")}`);
      }
      const pastMonths = months.filter((m) => m <= curMonth);
      const refMonth = pastMonths[pastMonths.length - 1] ?? null;

      const byNhom = new Map<string, any[]>();
      for (const s of snaps) {
        if (!byNhom.has(s.nhom_san_pham)) byNhom.set(s.nhom_san_pham, []);
        byNhom.get(s.nhom_san_pham)!.push(s);
      }
      const nhoms = [...byNhom.keys()].sort();
      const asOf = (nhom: string, m: string) => {
        let hit: any = null;
        for (const s of byNhom.get(nhom)!) if (String(s.ky_cap_nhat).slice(0, 7) <= m) hit = s;
        return hit;
      };

      // SL mỗi snapshot theo miền được phép
      const trendIds = new Set<number>();
      for (const m of pastMonths) for (const n of nhoms) { const s = asOf(n, m); if (s) trendIds.add(s.id); }
      const mienRows = trendIds.size
        ? await fetchAll((from, to) => app.from("v_snapshot_mien_sl")
            .select("snapshot_id, mien, sl").in("snapshot_id", [...trendIds])
            .order("snapshot_id").order("mien").range(from, to))
        : [];
      const slBySnap = new Map<number, number>();
      for (const r of mienRows) {
        if (mienF && !mienF.includes(r.mien)) continue;
        slBySnap.set(r.snapshot_id, (slBySnap.get(r.snapshot_id) ?? 0) + Number(r.sl ?? 0));
      }

      const trend = months.map((m) => {
        if (m > curMonth) return { ky: m, sl: null, chi_tiet: [] };
        const chi_tiet = nhoms.map((n) => {
          const s = asOf(n, m);
          return s && {
            nhom_san_pham: n, ky_snapshot: s.ky_cap_nhat, sl: slBySnap.get(s.id) ?? 0,
            cap_nhat_trong_thang: String(s.ky_cap_nhat).slice(0, 7) === m,
          };
        }).filter(Boolean) as any[];
        return { ky: m, sl: chi_tiet.length ? chi_tiet.reduce((t, c) => t + c.sl, 0) : null, chi_tiet };
      });

      // Snapshot hiện hành của FY (tại refMonth) + kỳ liền trước để tính thay đổi
      const current: { nhom: string; snap: any; prev: any }[] = [];
      if (refMonth) for (const n of nhoms) {
        const s = asOf(n, refMonth);
        if (!s) continue;
        const list = byNhom.get(n)!;
        current.push({ nhom: n, snap: s, prev: list[list.indexOf(s) - 1] ?? null });
      }
      const itemIds = current.flatMap((c) => c.prev ? [c.snap.id, c.prev.id] : [c.snap.id]);
      const items = itemIds.length ? await fetchSnapshotItems(admin, itemIds, null) : [];
      const inMien = (r: any) => !mienF || mienF.includes(r.mien);
      const norm = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

      const curItems: any[] = [];
      const nhom_table = current.map(({ nhom, snap, prev }) => {
        const cur = items.filter((r) => r.snapshot_id === snap.id);
        const visible = cur.filter(inMien);
        curItems.push(...visible.map((r) => ({ ...r, nhom_san_pham: nhom })));
        const d = prev ? computeDiff(items.filter((r) => r.snapshot_id === prev.id), cur) : null;
        const inScope = (r: any) => inMien(r) || (!!mienF && mienF.includes(r.tu_mien));
        return {
          nhom_san_pham: nhom, snapshot_id: snap.id, ky_cap_nhat: snap.ky_cap_nhat,
          created_at: snap.created_at, created_by: snap.created_by,
          sl: sumSl(visible), so_dong: visible.length,
          so_bv: new Set(visible.map((r) => norm(r.ma_bv || r.ten_bv))).size,
          ky_truoc: prev?.ky_cap_nhat ?? null,
          sl_them: d ? sumSl(d.added.filter(inScope)) : null,
          sl_thu_hoi: d ? sumSl(d.removed.filter(inScope)) : null,
          so_chuyen: d ? d.moved.filter(inScope).length : null,
          chua_cap_nhat_thang: String(snap.ky_cap_nhat).slice(0, 7) < refMonth!,
        };
      });

      type BvAgg = { ma_bv: string | null; ten_bv: string; sl: number; so_dong: number; nhom: Set<string> };
      const mienMap = new Map<string, { sl: number; bvs: Map<string, BvAgg> }>();
      const ktvMap = new Map<string, { ktv: string; sl: number; bvs: Set<string> }>();
      for (const r of curItems) {
        const mk = r.mien || "Chưa xác định miền";
        if (!mienMap.has(mk)) mienMap.set(mk, { sl: 0, bvs: new Map() });
        const M = mienMap.get(mk)!;
        const sl = Number(r.so_luong ?? 0);
        M.sl += sl;
        const bk = norm(r.ma_bv || r.ten_bv);
        if (!M.bvs.has(bk)) M.bvs.set(bk, { ma_bv: r.ma_bv, ten_bv: r.ten_bv || r.ma_bv || "—", sl: 0, so_dong: 0, nhom: new Set() });
        const B = M.bvs.get(bk)!;
        B.sl += sl; B.so_dong++; B.nhom.add(r.nhom_san_pham);

        const kk = norm(r.ktv_phu_trach) || "";
        if (!ktvMap.has(kk)) ktvMap.set(kk, { ktv: r.ktv_phu_trach || "(chưa gán KTV)", sl: 0, bvs: new Set() });
        const K = ktvMap.get(kk)!;
        K.sl += sl; K.bvs.add(bk);
      }
      const ton_by_mien = [...mienMap.entries()].map(([mien, M]) => ({
        mien, sl: M.sl,
        children: [...M.bvs.values()].map((b) => ({ ...b, nhom: [...b.nhom].sort() })).sort((a, b) => b.sl - a.sl),
      })).sort((a, b) => b.sl - a.sl);
      const theo_ktv = [...ktvMap.values()]
        .map((k) => ({ ktv: k.ktv, sl: k.sl, so_bv: k.bvs.size }))
        .sort((a, b) => b.sl - a.sl);

      const sum = (k: string) => nhom_table.every((n: any) => n[k] == null) ? null
        : nhom_table.reduce((t: number, n: any) => t + Number(n[k] ?? 0), 0);
      return {
        ok: true, fy, fy_options, ref_month: refMonth,
        kpi: {
          tong_sl: sumSl(curItems),
          so_bv: new Set(curItems.map((r) => norm(r.ma_bv || r.ten_bv))).size,
          so_ktv: new Set(curItems.map((r) => norm(r.ktv_phu_trach)).filter(Boolean)).size,
          so_nhom: nhom_table.length,
          sl_them: sum("sl_them"), sl_thu_hoi: sum("sl_thu_hoi"), so_chuyen: sum("so_chuyen"),
        },
        trend, nhom_san_pham: nhom_table, ton_by_mien, theo_ktv,
      };
    }

    // ── Phân bổ CCDC: CCDC ký gửi (snapshot mới nhất) × quota thầu còn lại theo BV ──
    // params: { nhom_san_pham?, fiscal_year?, mien? } → mỗi BV: SL CCDC / TB, quota, GTCL, tỷ suất đầu tư,
    //   Dthu TH 12T (12 tháng tới tháng hiện tại − 1), khấu hao 12 tháng mặc định (1 năm),
    //   Hệ số đầu tư         = Dthu TH 12T / khấu hao 12 tháng (lần),
    //   Hệ số đầu tư dự kiến = quota / khấu hao thiết bị trên CÙNG kỳ dự kiến (lần):
    //     kỳ = tháng hiện tại → min(tháng hết hiệu lực quota muộn nhất, tháng hết khấu hao muộn nhất);
    //     quota mỗi đợt phân bổ đều theo thời gian hiệu lực, chỉ lấy phần rơi vào kỳ.
    case "phan_bo_ccdc": {
      const app = admin.schema("app_ccdc");
      const fy = Number(payload.fiscal_year) || fyOf(new Date());
      const fyLabel = "FY" + String(fy).slice(-2);

      let qS = app.from("snapshots").select("id, nhom_san_pham, ky_cap_nhat")
        .order("ky_cap_nhat", { ascending: false });
      if (perm.filterNhomSP?.length) qS = qS.in("nhom_san_pham", perm.filterNhomSP);
      const { data: snaps, error: eS } = await qS;
      if (eS) throw new Error(eS.message);
      const nhom_options = [...new Set((snaps ?? []).map((s: any) => s.nhom_san_pham))].sort();
      const nhom = nhom_options.includes(payload.nhom_san_pham) ? payload.nhom_san_pham : nhom_options[0];
      if (!nhom) return { ok: true, fy, nhom_options, rows: [] };
      const snap = (snaps ?? []).find((s: any) => s.nhom_san_pham === nhom);

      const [items, quota, dt12, dots, cfg] = await Promise.all([
        fetchSnapshotItems(admin, [snap.id], null),
        fetchAll((from, to) => app.from("v_quota_kh_nhom").select("*")
          .eq("nam_tai_chinh", fyLabel).eq("nhom_san_pham", nhom)
          .order("ma_khach_hang").range(from, to)),
        fetchAll((from, to) => app.from("v_dt_12t_kh_nhom").select("ma_khach_hang, dt_12t, tu_thang, den_thang")
          .eq("nhom_san_pham", nhom).order("ma_khach_hang").range(from, to)),
        fetchAll((from, to) => app.from("v_quota_dot_hieu_luc")
          .select("nam_tai_chinh, ma_khach_hang, loai, thang_thau, thoi_gian, thang_het, quota_tien")
          .eq("nhom_san_pham", nhom).order("ma_khach_hang").order("thang_thau").range(from, to)),
        admin.schema("shared").from("app_config").select("value").eq("key", "current_month").maybeSingle(),
      ]);

      // Cửa sổ 12 tháng kết thúc ở tháng hiện tại − 1 (cùng cửa sổ với v_dt_12t_kh_nhom)
      const curMonth = String(cfg.data?.value ?? new Date().toISOString().slice(0, 7)).slice(0, 7);
      const monthIdx = (d: string) => { const [y, m] = d.slice(0, 7).split("-").map(Number); return y * 12 + m - 1; };
      const winTo = monthIdx(curMonth) - 1, winFrom = winTo - 11;
      const idxLabel = (i: number) => Math.floor(i / 12) + "-" + String(i % 12 + 1).padStart(2, "0");
      // Khấu hao 12 tháng mặc định (1 năm khấu hao đường thẳng) của mỗi thiết bị có giá,
      // không phụ thuộc ngày ký gửi. Thời gian khấu hao < 12 tháng → cả nguyên giá.
      const khauHao12t = (r: any) => {
        const cost = Number(r.chi_phi_khau_hao ?? 0) * Number(r.so_luong ?? 0);
        const soThang = Math.round(Number(r.so_nam_khau_hao ?? 0) * 12);
        if (!(cost > 0) || !(soThang > 0)) return 0;
        return cost / soThang * Math.min(12, soThang);
      };
      const dtByKh = new Map<string, number>();
      for (const d of dt12) dtByKh.set(String(d.ma_khach_hang).trim().toUpperCase(), Number(d.dt_12t ?? 0));

      // Tháng hết khấu hao của 1 thiết bị: từ tháng ký gửi + số tháng KH − 1.
      // Không có ngày ký gửi → như view GTCL: chưa khấu hao, tính từ tháng kỳ snapshot.
      const kySnap = monthIdx(String(snap.ky_cap_nhat));
      const lichKh = (r: any) => {
        const cost = Number(r.chi_phi_khau_hao ?? 0) * Number(r.so_luong ?? 0);
        const soThang = Math.round(Number(r.so_nam_khau_hao ?? 0) * 12);
        if (!(cost > 0) || !(soThang > 0)) return null;
        const ngay = r.ngay_ky_gui || r.ngay_dat;
        const bd = ngay ? monthIdx(String(ngay)) : kySnap;
        return { bd, het: bd + soThang - 1, thang: cost / soThang };
      };
      const trung = (a1: number, a2: number, b1: number, b2: number) => Math.max(0, Math.min(a2, b2) - Math.max(a1, b1) + 1);

      // Đợt thầu còn hiệu lực / chưa tới (mọi FY) + thầu cũ của FY đang xem
      const curIdx = monthIdx(curMonth);
      const fyEnd = (fy + 1) * 12 + 2; // T3 năm sau
      type Dot = { cu: boolean; bd: number | null; het: number | null; tg: number; tien: number };
      const dotByKh = new Map<string, Dot[]>();
      for (const q of dots) {
        const k = String(q.ma_khach_hang ?? "").trim().toUpperCase();
        if (!k || (q.loai === "cu" && q.nam_tai_chinh !== fyLabel)) continue;
        if (!dotByKh.has(k)) dotByKh.set(k, []);
        dotByKh.get(k)!.push({
          cu: q.loai === "cu",
          bd: q.thang_thau ? monthIdx(String(q.thang_thau)) : null,
          het: q.thang_het ? monthIdx(String(q.thang_het)) : null,
          tg: Number(q.thoi_gian ?? 0), tien: Number(q.quota_tien ?? 0),
        });
      }

      // Kỳ dự kiến của 1 BV và quota / khấu hao trong kỳ đó
      const duKien = (maBv: string | null, kd: number, tb: { bd: number; het: number; thang: number }[]) => {
        if (!tb.length) return null;
        const hetKh = Math.max(...tb.map((t) => t.het));
        if (hetKh < curIdx) return null;
        const ds = maBv ? (dotByKh.get(String(maBv).trim().toUpperCase()) ?? []) : [];
        // Quota khả dụng còn hiệu lực tới đợt đang chạy muộn nhất; có thầu cũ / không rõ → hết FY
        const dangChay = ds.filter((d) => !d.cu && d.bd != null && d.het != null && d.bd <= curIdx && d.het >= curIdx);
        let hetKd = dangChay.length ? Math.max(...dangChay.map((d) => d.het!)) : fyEnd;
        if (ds.some((d) => d.cu)) hetKd = Math.max(hetKd, fyEnd);
        let hetQuota = curIdx - 1, quotaKy = 0;
        if (kd > 0) {
          quotaKy += kd * trung(curIdx, hetKd, curIdx, hetKh) / (hetKd - curIdx + 1);
          hetQuota = hetKd;
        }
        for (const d of ds) {
          if (d.cu || d.bd == null || d.het == null || d.bd <= curIdx || !(d.tg > 0)) continue;
          const ov = trung(d.bd, d.het, curIdx, hetKh);
          if (ov > 0) { quotaKy += d.tien * ov / d.tg; hetQuota = Math.max(hetQuota, d.het); }
        }
        // Không có quota → vẫn so trên kỳ tới hết FY để hệ số = 0
        const kyDen = Math.min(hetKh, hetQuota >= curIdx ? hetQuota : fyEnd);
        const khKy = tb.reduce((s, t) => s + t.thang * trung(t.bd, t.het, curIdx, kyDen), 0);
        return { tu: idxLabel(curIdx), den: idxLabel(kyDen), quota: Math.round(quotaKy), khau_hao: Math.round(khKy) };
      };

      // Bỏ số thứ tự bộ ở cuối tên ("CCDC NSK GỐI - NAM - 05" → "CCDC NSK GỐI") để gom theo loại
      const loaiOf = (ten: string) => String(ten ?? "").trim()
        .replace(/\s+-\s+(?:(?:nam|bắc|bac|trung|mb|mn|mt)\s+-\s+)?\d+$/iu, "").trim();
      const norm = (s: unknown) => String(s ?? "").trim().toUpperCase();

      type Row = {
        ma_bv: string | null; ten_bv: string | null; mien: string | null;
        sl_ccdc: number; sl_tb: number; loai: Record<string, number>; ktv: string[];
        nguyen_gia: number; gtcl: number; sl_co_gia: number; khau_hao_12t: number;
        tb: { bd: number; het: number; thang: number }[];
        quota: any | null;
      };
      const byBv = new Map<string, Row>();
      for (const r of items) {
        const k = r.ma_bv ? norm(r.ma_bv) : "TEN|" + norm(r.ten_bv);
        if (!byBv.has(k)) byBv.set(k, { ma_bv: r.ma_bv, ten_bv: r.ten_bv, mien: r.mien, sl_ccdc: 0, sl_tb: 0, loai: {}, ktv: [], nguyen_gia: 0, gtcl: 0, sl_co_gia: 0, khau_hao_12t: 0, tb: [], quota: null });
        const b = byBv.get(k)!;
        const sl = Number(r.so_luong ?? 0);
        // Thiết bị đếm riêng; phân bổ theo quota (loại, ngưỡng) chỉ tính CCDC
        if (r.phan_loai === "TB") b.sl_tb += sl;
        else {
          b.sl_ccdc += sl;
          const l = loaiOf(r.ten_ccdc);
          b.loai[l] = (b.loai[l] ?? 0) + sl;
        }
        if (r.ktv_phu_trach && !b.ktv.includes(r.ktv_phu_trach)) b.ktv.push(r.ktv_phu_trach);
        if (r.gtcl != null) {
          b.nguyen_gia += Number(r.nguyen_gia ?? 0);
          b.gtcl += Number(r.gtcl);
          b.sl_co_gia += sl;
        }
        b.khau_hao_12t += khauHao12t(r);
        // Lịch khấu hao các thiết bị còn GTCL → kỳ dự kiến
        if (Number(r.gtcl ?? 0) > 0) {
          const l = lichKh(r);
          if (l) b.tb.push(l);
        }
      }
      for (const q of quota) {
        if (!q.ma_khach_hang) continue;
        const k = norm(q.ma_khach_hang);
        if (!byBv.has(k)) byBv.set(k, { ma_bv: q.ma_khach_hang, ten_bv: q.khach_hang, mien: null, sl_ccdc: 0, sl_tb: 0, loai: {}, ktv: [], nguyen_gia: 0, gtcl: 0, sl_co_gia: 0, khau_hao_12t: 0, tb: [], quota: null });
        byBv.get(k)!.quota = q;
      }

      // Miền cho BV chỉ có quota (chưa có trong snapshot): dm_dia_ban theo nhóm SP, tháng hiện hành
      const thieuMien = [...byBv.values()].filter((b) => !b.mien && b.ma_bv).map((b) => b.ma_bv!);
      if (thieuMien.length) {
        const thang = quota[0]?.current_month ?? new Date().toISOString().slice(0, 7);
        const { data, error } = await app.rpc("fn_mien_bv_list", { p_ma_bv: thieuMien, p_nhom: nhom, p_thang: thang });
        if (error) throw new Error(error.message);
        for (const m of (data ?? [])) {
          const b = byBv.get(norm(m.ma_bv));
          if (b && !b.mien) b.mien = m.mien;
        }
      }

      // Tên BV theo danh mục khách hàng (kể cả BV chỉ có quota), không lấy tên trong file / quota
      const maBvList = [...byBv.values()].map((b) => b.ma_bv).filter(Boolean) as string[];
      const tenBv = new Map<string, string>();
      for (let i = 0; i < maBvList.length; i += 300) {
        const { data, error } = await admin.schema("shared").from("dm_khach_hang")
          .select("customer_id, customer_name, customer_alias").in("customer_id", maBvList.slice(i, i + 300).map(norm));
        if (error) throw new Error(error.message);
        for (const k of (data ?? [])) {
          const ten = String(k.customer_alias ?? "").trim() || String(k.customer_name ?? "").trim();
          if (ten) tenBv.set(norm(k.customer_id), ten);
        }
      }

      const num = (v: unknown) => Number(v ?? 0);
      const mienF = mienScope(perm, payload.mien);
      const rows = [...byBv.values()]
        .filter((b) => !mienF || mienF.includes(b.mien as string))
        .map((b) => ({
          ma_bv: b.ma_bv, mien: b.mien,
          ten_bv: (b.ma_bv && tenBv.get(norm(b.ma_bv))) || b.ten_bv || b.quota?.khach_hang || b.ma_bv,
          sl_ccdc: b.sl_ccdc, sl_tb: b.sl_tb, loai: b.loai, ktv: b.ktv,
          co_quota: !!b.quota,
          quota_tien_on_hand: num(b.quota?.quota_tien_on_hand),
          quota_tien_sap_toi: num(b.quota?.quota_tien_sap_toi),
          thang_thau_sap_toi: b.quota?.thang_thau_sap_toi ?? null,
          dt_thuc_hien: num(b.quota?.dt_thuc_hien),
          dt_3_thang: num(b.quota?.dt_3_thang),
          quota_tien_con_lai: num(b.quota?.quota_tien_con_lai),
          nguyen_gia: b.nguyen_gia, gtcl: b.gtcl, sl_co_gia: b.sl_co_gia,
          khau_hao_12t: Math.round(b.khau_hao_12t),
          dt_12t: b.ma_bv ? (dtByKh.get(norm(b.ma_bv)) ?? 0) : 0,
          du_kien: duKien(b.ma_bv, b.quota ? num(b.quota.quota_tien_con_lai) : 0, b.tb),
        }))
        .map((r) => ({
          ...r,
          // Dthu TH 12T / khấu hao 12T
          he_so_dau_tu: r.khau_hao_12t > 0 ? r.dt_12t / r.khau_hao_12t : null,
          // Quota / khấu hao trong cùng kỳ dự kiến
          he_so_dau_tu_du_kien: r.du_kien && r.du_kien.khau_hao > 0 ? r.du_kien.quota / r.du_kien.khau_hao : null,
        }));

      return {
        ok: true, fy, nam_tai_chinh: fyLabel, nhom_san_pham: nhom, nhom_options,
        snapshot: { id: snap.id, ky_cap_nhat: snap.ky_cap_nhat },
        current_month: quota[0]?.current_month ?? null,
        dt_12t_tu: idxLabel(winFrom), dt_12t_den: idxLabel(winTo),
        loai_options: [...new Set(rows.flatMap((r) => Object.keys(r.loai)))].sort(),
        rows,
      };
    }

    default:
      return { ok: false, error: "unknown_action" };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);

  const secret = Deno.env.get("TOKEN_SECRET");
  if (!secret) return json({ ok: false, error: "TOKEN_SECRET chua duoc set" }, 500);

  let body: any;
  try { body = await req.json(); } catch { return json({ ok: false, error: "bad_body" }, 400); }

  const { action, token, payload } = body ?? {};
  if (!action) return json({ ok: false, error: "missing_action" }, 400);

  const session = await verifyToken(token, secret);
  if (!session) return json({ ok: false, error: "unauthorized" }, 401);

  const admin = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    (Deno.env.get("SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "",
  );

  // Token còn hạn chưa đủ: khoá tài khoản hoặc đổi quyền phải có hiệu lực ngay ở lượt gọi kế tiếp.
  // Vai trò, BU, miền, scope lấy từ shared.users hiện tại, không lấy theo token lúc đăng nhập.
  const { data: dbUser, error: userErr } = await admin
    .schema("shared").from("users")
    .select("active, role, bu, mien, scope, ho_va_ten")
    .eq("username", session.username)
    .maybeSingle();
  if (userErr) return json({ ok: false, error: "server_error" }, 500);
  if (!dbUser || dbUser.active === false) return json({ ok: false, error: "unauthorized" }, 401);
  session.role = String(dbUser.role || "").toLowerCase();
  session.bu = dbUser.bu ?? "";
  // Miền rỗng nghĩa là không giới hạn, nên thiếu thì về "MB" như lúc đăng nhập.
  session.mien = dbUser.mien || "MB";
  session.scope = dbUser.scope ?? "";
  session.ho_ten = dbUser.ho_va_ten || session.username;

  try {
    const result = await handleAction(action, payload ?? {}, session, admin);
    const status = result && (result as any).ok === false ? 400 : 200;
    return json(result, status);
  } catch (e) {
    return json({ ok: false, error: (e as Error).message || "server_error" }, 500);
  }
});
