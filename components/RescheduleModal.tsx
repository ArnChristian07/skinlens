import { useMemo, useState } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";
import { CircleAlert } from "lucide-react-native";

import { AppointmentSlotPicker } from "@/components/AppointmentSlotPicker";
import { Notice, UiModal } from "@/components/ui";
import {
  BOOKED_SLOT_MESSAGE,
  HELD_SLOT_MESSAGE,
  OWN_OVERLAP_MESSAGE,
  PAST_TIME_MESSAGE,
  PENDING_HERE_MESSAGE,
  rescheduleRequest,
  type AppointmentRow,
} from "@/lib/db/appointments";
import {
  findOwnConflict,
  formatSlotDay,
  formatSlotTime,
  ownBusyTimes,
} from "@/utils/booking-slots";

function isInPast(d: Date): boolean {
  return d.getTime() <= Date.now();
}

/**
 * Render with `key={row?.id}` so each request opens with a fresh picker.
 *
 * Handles both:
 * - bumped requests (`needs_reschedule → requested`) whose slot was taken by another visit;
 * - patient-initiated reschedules of an upcoming confirmed visit (`scheduled → requested`).
 *
 * The slot picker greys out already-booked times before the server re-checks on save.
 */
export function RescheduleModal({
  row,
  clinicName,
  clinicHours,
  clinicTimezone = null,
  slotMinutes,
  ownRows = [],
  onDismiss,
  onDone,
}: {
  /** The appointment being rescheduled, or null when closed. */
  row: AppointmentRow | null;
  clinicName: string;
  /** Clinic hours text, used to lay out the slot grid. */
  clinicHours?: string | null;
  /** Clinic IANA timezone (defaults to device local time). */
  clinicTimezone?: string | null;
  /** Clinic slot duration in minutes. */
  slotMinutes?: number;
  /** All of the patient's appointments — their other visits block nearby times. */
  ownRows?: AppointmentRow[];
  onDismiss: () => void;
  onDone: () => void | Promise<void>;
}) {
  const { height } = useWindowDimensions();
  const [picked, setPicked] = useState<Date | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [slotsRefresh, setSlotsRefresh] = useState(0);

  const isConfirmedMove = row?.status === "scheduled";
  const ownTimes = useMemo(
    () => ownBusyTimes(ownRows, new Date(), row?.id, slotMinutes),
    [ownRows, row?.id, slotMinutes],
  );

  const previousIso = isConfirmedMove ? row?.scheduled_at : row?.preferred_time;
  const previous = previousIso ? new Date(previousIso) : null;

  const save = async () => {
    if (!row || saving) return;
    if (!picked) {
      setError("Pick an open time first.");
      return;
    }
    setError(null);
    if (isInPast(picked)) {
      setError(PAST_TIME_MESSAGE);
      return;
    }
    if (isConfirmedMove && previous && picked.getTime() === previous.getTime()) {
      setError("Pick a different time from your current visit.");
      return;
    }
    const conflict = findOwnConflict(ownRows, row.clinic_id, picked, {
      excludeId: row.id,
      slotMinutes,
    });
    if (conflict) {
      if (conflict.kind === "pending_here") {
        setError(PENDING_HERE_MESSAGE);
      } else {
        setPicked(null);
        setError(OWN_OVERLAP_MESSAGE);
      }
      return;
    }
    setSaving(true);
    try {
      await rescheduleRequest(row.id, picked.toISOString(), { fromScheduled: isConfirmedMove });
      await onDone();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (
        msg === BOOKED_SLOT_MESSAGE ||
        msg === HELD_SLOT_MESSAGE ||
        msg === OWN_OVERLAP_MESSAGE ||
        msg === PAST_TIME_MESSAGE
      ) {
        // The picked slot is dead — clear it and reload the booked times.
        setPicked(null);
        setSlotsRefresh((n) => n + 1);
      }
      setError(msg || "Couldn't save the new time. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const prevLabel =
    previous && !Number.isNaN(previous.getTime())
      ? `${formatSlotDay(previous, clinicTimezone)} · ${formatSlotTime(previous, clinicTimezone)}`
      : null;

  return (
    <UiModal
      visible={row !== null}
      onDismiss={saving ? () => {} : onDismiss}
      title={isConfirmedMove ? "Reschedule visit" : "Pick a new time"}
      message={
        isConfirmedMove
          ? prevLabel
            ? `Your confirmed visit (${prevLabel}) at ${clinicName} will be released while the clinic confirms your new time.`
            : `Choose a new schedule at ${clinicName} and the clinic will confirm it.`
          : prevLabel
            ? `${prevLabel} at ${clinicName} was booked by another patient. Choose another schedule and the clinic will review it.`
            : `Choose another schedule at ${clinicName} and the clinic will review it.`
      }
      actions={[
        {
          label: isConfirmedMove ? "Request new time" : "Send new time",
          kind: "primary",
          loading: saving,
          onPress: () => void save(),
        },
        { label: "Not now", kind: "ghost", onPress: onDismiss },
      ]}
    >
      {row ? (
        <View className="flex-col gap-3 w-full">
          <ScrollView
            style={{ maxHeight: Math.max(280, height * 0.45) }}
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
          >
            <AppointmentSlotPicker
              clinicId={row.clinic_id}
              doctorId={row.doctor_id}
              hoursText={clinicHours}
              slotMinutes={slotMinutes}
              timeZone={clinicTimezone}
              value={picked}
              ownTimes={ownTimes}
              refreshKey={slotsRefresh}
              excludeId={row.id}
              onChange={(d) => {
                setPicked(d);
                setError(null);
              }}
            />
          </ScrollView>
          {error ? <Notice icon={CircleAlert} copy={error} /> : null}
        </View>
      ) : null}
    </UiModal>
  );
}
