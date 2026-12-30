-- =====================================================================
-- Migration: đóng quyền truy cập trực tiếp vào schema app_ccdc
--
-- Vấn đề: schema.sql, migrate_ngan_sach_v2.sql và migrate_snapshot_ky_gui.sql
-- cho role `authenticated` đọc, thêm, sửa, xoá mọi bảng app_ccdc
-- (policy p_read_auth / p_write_auth dùng using (true)). App KPI cấp JWT có
-- role `authenticated` cho mọi tài khoản đang hoạt động, nên bất kỳ ai đăng
-- nhập được KPI đều gọi thẳng REST API để đọc và ghi dữ liệu CCDC.
--
-- App CCDC không cần các quyền này: frontend chỉ gọi edge function ccdc-api,
-- ccdc-api và các script import dùng service_role. Quyền của service_role
-- giữ nguyên.
--
-- Chạy 1 lần trên SQL Editor. Idempotent, 1 transaction: bước kiểm tra cuối
-- báo lỗi thì toàn bộ thay đổi được huỷ.
--
-- KHÔNG chạy lại schema.sql, migrate_ngan_sach_v2.sql hay
-- migrate_snapshot_ky_gui.sql sau file này: chúng cấp lại các quyền trên.
-- Nếu buộc phải chạy lại thì chạy file này ngay sau đó.
--
-- KIỂM TRA TRƯỚC KHI CHẠY (chỉ đọc). Câu này tìm hàm và view NGOÀI app_ccdc
-- có dùng app_ccdc. Trong các repo hiện không có; nếu ra dòng nào thì xem nó
-- có chạy bằng quyền authenticated không trước khi chạy migration:
--
--   select 'ham' as loai, p.oid::regprocedure::text as ten, p.prosecdef as security_definer
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where p.prosrc ilike '%app_ccdc%' and n.nspname <> 'app_ccdc'
--   union all
--   select 'view', format('%I.%I', schemaname, viewname), null
--   from pg_views
--   where definition ilike '%app_ccdc%' and schemaname <> 'app_ccdc';
-- =====================================================================

begin;

-- 1. Bỏ hai policy mở trên mọi bảng app_ccdc. RLS vẫn bật.
do $$
declare r record;
begin
  for r in
    select tablename, policyname
    from pg_policies
    where schemaname = 'app_ccdc'
      and policyname in ('p_read_auth', 'p_write_auth')
  loop
    execute format('drop policy %I on app_ccdc.%I', r.policyname, r.tablename);
  end loop;

  for r in select tablename from pg_tables where schemaname = 'app_ccdc' loop
    execute format('alter table app_ccdc.%I enable row level security', r.tablename);
  end loop;
end $$;

-- 2. Thu hồi quyền trên bảng, view, sequence và trên chính schema.
--    "all tables" gồm cả view; view chạy bằng quyền chủ nên không chịu RLS.
revoke all on all tables    in schema app_ccdc from public, anon, authenticated;
revoke all on all sequences in schema app_ccdc from public, anon, authenticated;
revoke all on schema app_ccdc from public, anon, authenticated;

-- 3. Bảng và sequence tạo mới sau này cũng không tự cấp quyền.
alter default privileges in schema app_ccdc
  revoke all on tables from anon, authenticated;
alter default privileges in schema app_ccdc
  revoke all on sequences from anon, authenticated;

-- 4. Kiểm tra: anon/authenticated không còn quyền, service_role vẫn đủ quyền.
do $$
declare v_loi text;
begin
  select string_agg(format('%s: %s', r.rolname, c.relname), ', ')
    into v_loi
  from pg_class c
  cross join (values ('anon'), ('authenticated')) as r(rolname)
  where c.relnamespace = 'app_ccdc'::regnamespace
    and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and has_table_privilege(r.rolname, c.oid, 'select, insert, update, delete');
  if v_loi is not null then
    raise exception 'Vẫn còn quyền trên app_ccdc: %', v_loi;
  end if;

  if has_schema_privilege('anon', 'app_ccdc', 'usage')
     or has_schema_privilege('authenticated', 'app_ccdc', 'usage') then
    raise exception 'anon/authenticated vẫn còn USAGE trên schema app_ccdc';
  end if;

  if not has_schema_privilege('service_role', 'app_ccdc', 'usage') then
    raise exception 'service_role mất USAGE trên schema app_ccdc';
  end if;

  select string_agg(c.relname, ', ')
    into v_loi
  from pg_class c
  where c.relnamespace = 'app_ccdc'::regnamespace
    and c.relkind in ('r', 'p')
    and not (has_table_privilege('service_role', c.oid, 'select')
             and has_table_privilege('service_role', c.oid, 'insert')
             and has_table_privilege('service_role', c.oid, 'update')
             and has_table_privilege('service_role', c.oid, 'delete'));
  if v_loi is not null then
    raise exception 'service_role thiếu quyền trên: %', v_loi;
  end if;
end $$;

commit;

-- ─── ROLLBACK (chạy tay nếu cần; mở lại đúng lỗ hổng trên) ───────────────
-- begin;
-- grant usage on schema app_ccdc to authenticated, anon;
-- grant select, insert, update, delete on all tables in schema app_ccdc to authenticated;
-- grant usage, select on all sequences in schema app_ccdc to authenticated;
-- alter default privileges in schema app_ccdc
--   grant select, insert, update, delete on tables to authenticated;
-- do $$
-- declare t text;
-- begin
--   foreach t in array array['ccdc_thuoc_tinh','cau_hinh_khau_hao','tai_san','giao_dich',
--                            'ngan_sach','snapshots','snapshot_items'] loop
--     execute format('create policy p_read_auth on app_ccdc.%I for select to authenticated using (true)', t);
--     execute format('create policy p_write_auth on app_ccdc.%I for all to authenticated using (true) with check (true)', t);
--   end loop;
-- end $$;
-- commit;
-- (Các view đã revoke riêng trong migration cũ, như v_quota_kh_nhom, sẽ bị cấp
--  lại bởi "all tables"; chạy lại lệnh revoke của chúng nếu rollback.)
