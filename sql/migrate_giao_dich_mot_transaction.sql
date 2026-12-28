-- =====================================================================
-- Migration: tạo giao dịch CCDC trong một transaction (action create_giao_dich)
--   Trước: ccdc-api trừ số lượng nguồn, tạo dòng tài sản mới rồi ghi sổ bằng ba lệnh rời.
--   Lỗi giữa chừng làm mất số lượng; hai người thao tác cùng lúc thì bản sau ghi đè bản trước.
--   Sau:  một hàm, khoá dòng tài sản nguồn (for update). Lỗi ở đâu thì không gì được ghi.
--   Thêm: tài sản đã Inactive (đã huỷ / báo mất) không huỷ, báo mất hay điều chuyển lần nữa.
--         Màn hình chỉ cho chọn tài sản Active, nên chỉ gặp khi hai người bấm cùng lúc.
--
-- Chạy file này TRƯỚC khi deploy ccdc-api bản gọi fn_tao_giao_dich.
-- Rollback: deploy lại ccdc-api bản trước, rồi
--   drop function if exists app_ccdc.fn_tao_giao_dich(jsonb);
-- =====================================================================
begin;

-- p: payload của create_giao_dich (ccdc-api đã kiểm quyền, loại, số lượng và điền sẵn `ngay`).
-- Trả { ok, tai_san_id } hoặc { ok: false, error }.
create or replace function app_ccdc.fn_tao_giao_dich(p jsonb)
returns jsonb
language plpgsql
set search_path to ''
as $$
declare
  v_loai text    := p ->> 'loai';
  v_ngay date    := (p ->> 'ngay')::date;
  v_sl   numeric := (p ->> 'so_luong')::numeric;
  v_ghi  text    := nullif(p ->> 'ghi_chu', '');
  n      app_ccdc.tai_san%rowtype;   -- tài sản nguồn
  v_full boolean;
  v_id   bigint;
  v_tt   text;
  v_lvt  text;
  v_mien text;
  v_pic  text;
  v_pid  text;
begin
  if v_loai = 'nhap_moi' then
    insert into app_ccdc.tai_san
      (ma_bravo, serial, vi_tri, loai_vi_tri, mien, pic, pic_id, tinh_trang, trang_thai_hd,
       so_luong, nguyen_gia, ngay_mua, ghi_chu)
    values
      (p ->> 'ma_bravo', nullif(p ->> 'serial', ''), nullif(p ->> 'vi_tri', ''), nullif(p ->> 'loai_vi_tri', ''),
       nullif(p ->> 'mien', ''), nullif(p ->> 'pic', ''), nullif(p ->> 'pic_id', ''), 'dang_dung', 'Active',
       v_sl, coalesce(nullif(p ->> 'don_gia', '')::numeric, 0),
       coalesce(nullif(p ->> 'ngay_mua', '')::date, v_ngay), v_ghi)
    returning id into v_id;
    insert into app_ccdc.giao_dich (ngay, loai, ma_bravo, tai_san_id, so_luong, don_gia, ghi_chu)
    values (v_ngay, 'nhap_moi', p ->> 'ma_bravo', v_id, v_sl, coalesce(nullif(p ->> 'don_gia', '')::numeric, 0), v_ghi);
    return jsonb_build_object('ok', true, 'tai_san_id', v_id);
  end if;

  if v_loai is null or v_loai not in ('huy', 'mat', 'dieu_chuyen') then
    return jsonb_build_object('ok', false, 'error', 'invalid_loai');
  end if;

  select * into n from app_ccdc.tai_san where id = (p ->> 'tai_san_id')::bigint for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'tai_san_not_found');
  end if;
  if n.trang_thai_hd <> 'Active' then
    return jsonb_build_object('ok', false, 'error', 'Tài sản đã được huỷ hoặc báo mất. Tải lại danh sách rồi thử lại.');
  end if;
  if v_sl > n.so_luong then
    return jsonb_build_object('ok', false, 'error', 'so_luong_exceeds_ton');
  end if;
  v_full := v_sl = n.so_luong;
  if n.serial is not null and n.serial <> '' and not v_full then
    return jsonb_build_object('ok', false, 'error', 'tb_serial_khong_the_split');
  end if;

  -- Thao tác một phần: bớt số lượng ở dòng nguồn, phần tách ra thành dòng tài sản mới.
  if not v_full then
    update app_ccdc.tai_san set so_luong = n.so_luong - v_sl, updated_at = now() where id = n.id;
  end if;

  if v_loai in ('huy', 'mat') then
    v_tt := case when v_loai = 'mat' then 'mat' else coalesce(nullif(p ->> 'tinh_trang_dich', ''), 'hong') end;
    if v_full then
      update app_ccdc.tai_san set tinh_trang = v_tt, trang_thai_hd = 'Inactive', updated_at = now() where id = n.id;
      v_id := n.id;
    else
      insert into app_ccdc.tai_san
        (ma_bravo, vi_tri, loai_vi_tri, mien, pic, tinh_trang, trang_thai_hd, so_luong, nguyen_gia, ngay_mua, ghi_chu)
      values
        (n.ma_bravo, n.vi_tri, n.loai_vi_tri, n.mien, n.pic, v_tt, 'Inactive', v_sl, n.nguyen_gia, n.ngay_mua, v_ghi)
      returning id into v_id;
    end if;
    insert into app_ccdc.giao_dich (ngay, loai, ma_bravo, tai_san_id, so_luong, don_gia, ghi_chu)
    values (v_ngay, v_loai, n.ma_bravo, v_id, v_sl, n.nguyen_gia, v_ghi);
    return jsonb_build_object('ok', true, 'tai_san_id', v_id);
  end if;

  -- Điều chuyển: không gửi nơi đến / miền đến thì giữ như nguồn; PIC luôn theo đích.
  v_lvt  := coalesce(p ->> 'loai_vi_tri_den', n.loai_vi_tri);
  v_mien := coalesce(p ->> 'mien_den', n.mien);
  v_pic  := p ->> 'pic_den';
  v_pid  := p ->> 'pic_id_den';
  if v_full then
    update app_ccdc.tai_san set loai_vi_tri = v_lvt, mien = v_mien, pic = v_pic, pic_id = v_pid, updated_at = now()
     where id = n.id;
    v_id := n.id;
  else
    insert into app_ccdc.tai_san
      (ma_bravo, vi_tri, loai_vi_tri, mien, pic, pic_id, tinh_trang, trang_thai_hd, so_luong, nguyen_gia, ngay_mua, ghi_chu)
    values
      (n.ma_bravo, n.vi_tri, v_lvt, v_mien, v_pic, v_pid, n.tinh_trang, 'Active', v_sl, n.nguyen_gia, n.ngay_mua, v_ghi)
    returning id into v_id;
  end if;
  insert into app_ccdc.giao_dich
    (ngay, loai, ma_bravo, tai_san_id, so_luong, don_gia, vi_tri_tu, pic_tu, vi_tri_den, pic_den, ghi_chu)
  values
    (v_ngay, 'dieu_chuyen', n.ma_bravo, v_id, v_sl, n.nguyen_gia, n.pic_id, n.pic, v_pid, v_pic, v_ghi);
  return jsonb_build_object('ok', true, 'tai_san_id', v_id);
end $$;

-- Chỉ ccdc-api (service_role) được gọi.
revoke all on function app_ccdc.fn_tao_giao_dich(jsonb) from public, anon, authenticated;
grant execute on function app_ccdc.fn_tao_giao_dich(jsonb) to service_role;

commit;

notify pgrst, 'reload schema';
