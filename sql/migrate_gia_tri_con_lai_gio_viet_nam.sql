-- =====================================================================
-- Migration: giá trị còn lại CCDC tính đến hôm nay theo giờ Việt Nam
--   Trước: ngày tính mặc định là current_date theo giờ UTC. Từ 0h đến 7h sáng giờ Việt Nam,
--          "hôm nay" vẫn là hôm qua, nên tài sản tròn tháng đúng ngày đó thừa một tháng giá trị.
--   Sau:  ngày tính mặc định theo giờ Việt Nam. Công thức giữ nguyên.
--   View v_gia_tri_con_lai dùng ngày mặc định nên đổi theo, không cần tạo lại.
--   Giao dịch huỷ / báo mất truyền ngày giao dịch, không bị ảnh hưởng.
--
-- Chạy lại nhiều lần được. Không đổi dữ liệu, không cần deploy cùng lúc.
-- Rollback: chạy lại lệnh dưới với `ngay_tinh date default current_date`.
-- =====================================================================
create or replace function app_ccdc.fn_gia_tri_con_lai(
  nguyen_gia numeric, ngay_mua date, so_thang int,
  ngay_tinh date default (now() at time zone 'Asia/Ho_Chi_Minh')::date
) returns numeric language sql immutable as $$
  select case
    when nguyen_gia is null then 0
    when so_thang is null or so_thang <= 0 or ngay_mua is null then nguyen_gia
    else greatest(0,
      nguyen_gia
      * (so_thang - (extract(year  from age(ngay_tinh, ngay_mua)) * 12
                   + extract(month from age(ngay_tinh, ngay_mua)))::int)::numeric
      / so_thang)
  end;
$$;
