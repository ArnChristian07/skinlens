import AsyncStorage from "@react-native-async-storage/async-storage";

import { supabase } from "@/utils/supabase";
import { isMissingColumnError } from "./pg-errors";

// Verified hospitals — the source of truth is the Supabase `clinics` table (managed in the
// Supabase Dashboard).
export type VerifiedClinic = {
  id: string;
  name: string;
  specialty: string;
  clinic: string;
  address: string;
  latitude: number;
  longitude: number;
  rating: number;
  availableToday: boolean;
  phone: string;
  website: string;
  hours: string;
  description: string;
  timezone?: string;
  slotMinutes?: number;
};

const CACHE_KEY = "skinlens_verified_clinics_v1";

type ClinicRow = {
  id: string;
  name?: string | null;
  specialty?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  rating?: number | null;
  available_today?: boolean | null;
  phone?: string | null;
  website?: string | null;
  hours?: string | null;
  description?: string | null;
  timezone?: string | null;
  slot_minutes?: number | null;
};

function toVerifiedClinic(row: ClinicRow): VerifiedClinic | null {
  if (typeof row.latitude !== "number" || typeof row.longitude !== "number") {
    return null;
  }
  const name = row.name?.trim() || "Verified Clinic";
  const timezone = row.timezone?.trim() || undefined;
  const slotMinutes =
    typeof row.slot_minutes === "number" &&
    Number.isFinite(row.slot_minutes) &&
    row.slot_minutes >= 5
      ? Math.round(row.slot_minutes)
      : undefined;
  return {
    id: row.id,
    name,
    specialty: row.specialty?.trim() || "Dermatology",
    clinic: name,
    address: row.address?.trim() || "Address unavailable",
    latitude: row.latitude,
    longitude: row.longitude,
    rating: typeof row.rating === "number" ? row.rating : 0,
    availableToday: row.available_today === true,
    phone: row.phone ?? "",
    website: row.website ?? "",
    hours: row.hours ?? "",
    description: row.description ?? "",
    ...(timezone ? { timezone } : {}),
    ...(slotMinutes !== undefined ? { slotMinutes } : {}),
  };
}

const BASE_CLINIC_COLUMNS =
  "id, name, specialty, address, latitude, longitude, rating, available_today, phone, website, hours, description";

export async function getVerifiedClinics(): Promise<VerifiedClinic[]> {
  try {
    const primary = await supabase
      .from("clinics")
      .select(`${BASE_CLINIC_COLUMNS}, timezone, slot_minutes`)
      .eq("is_active", true)
      .order("name");

    let rows = primary.data as ClinicRow[] | null;
    let error = primary.error;

    if (error && isMissingColumnError(error)) {
      const fallback = await supabase
        .from("clinics")
        .select(BASE_CLINIC_COLUMNS)
        .eq("is_active", true)
        .order("name");
      rows = fallback.data as ClinicRow[] | null;
      error = fallback.error;
    }

    if (error) throw error;

    const mapped = (rows ?? [])
      .map(toVerifiedClinic)
      .filter((c): c is VerifiedClinic => c !== null);

    await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(mapped));
    return mapped;
  } catch (err) {
    // Offline or query failed — fall back to the last cached list.
    console.warn("[clinics] live fetch failed, using cache:", err);
    try {
      const cached = await AsyncStorage.getItem(CACHE_KEY);
      if (cached) return JSON.parse(cached) as VerifiedClinic[];
    } catch {
      /* corrupted cache — fall through to empty */
    }
    return [];
  }
}
