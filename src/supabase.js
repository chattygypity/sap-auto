import { createClient } from "@supabase/supabase-js";
import { readAccountRoute } from "./account-auth.js";

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
export const accountRoute = readAccountRoute(window.location.href);
export const supabase = url && key ? createClient(url, key, {
  auth: { detectSessionInUrl: accountRoute.mode !== "finish" }
}) : null;
export const passwordLinkClient = url && key && accountRoute.mode === "finish" ? createClient(url, key, {
  auth: { detectSessionInUrl: false, persistSession: false, autoRefreshToken: false, storageKey: "sap-auto-password-link" }
}) : null;
