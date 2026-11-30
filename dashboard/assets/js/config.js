// Cấu hình endpoint. Cùng Supabase project với sale-target/order/kpi
// nên user shared.users dùng chung, token do ccdc-login phát ra.
window.CCDC_CONFIG = {
  SUPABASE_URL: "https://nrfxymnfmjhbsgpipvkb.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_JM8qzaZsyxom_gWgt5vnuA_ww2H0q9r",
  FN_LOGIN_NAME: "ccdc-login",
  FN_API_NAME:   "ccdc-api",
  TOKEN_STORAGE_KEY: "ccdc.token.v1",
  USER_STORAGE_KEY:  "ccdc.user.v1",
};
