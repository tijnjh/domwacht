import type { LonLat } from "#lib/types";
import { useEffect, useState } from "react";

interface LocationButtonProps {
  onPosition: (position: LonLat | null) => void;
  onCenter: (position: LonLat) => void;
}

export function LocationButton({ onPosition, onCenter }: LocationButtonProps) {
  const [tracking, setTracking] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!tracking) {
      return undefined;
    }
    let active = true;
    let first = true;
    const watch = navigator.geolocation.watchPosition(
      ({ coords }) => {
        if (!active) {
          return;
        }
        const point = { lon: coords.longitude, lat: coords.latitude };
        onPosition(point);
        if (first) {
          first = false;
          setPending(false);
          onCenter(point);
        }
      },
      ({ code }) => {
        if (!active) {
          return;
        }
        setTracking(false);
        setPending(false);
        onPosition(null);
        setError(
          code === 1
            ? "Geef deze site toegang tot je locatie in de browser."
            : "Locatie niet gevonden. Probeer het opnieuw.",
        );
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 15_000 },
    );
    return () => {
      active = false;
      navigator.geolocation.clearWatch(watch);
    };
  }, [tracking, onCenter, onPosition]);

  function toggle() {
    if (!navigator.geolocation) {
      setError("Locatie is niet beschikbaar. Gebruik HTTPS en controleer je browser.");
      return;
    }
    setError("");
    if (tracking) {
      onPosition(null);
    }
    setTracking(!tracking);
    setPending(!tracking);
  }

  const label = tracking ? "Stop het volgen van mijn locatie" : "Toon mijn locatie";
  return (
    <div className="relative">
      <button
        type="button"
        onClick={toggle}
        title={label}
        aria-label={label}
        aria-pressed={tracking}
        className="grid size-8 cursor-pointer place-items-center rounded-sm border border-line bg-white/5 text-text hover:text-rain aria-pressed:border-rain aria-pressed:bg-location/20 aria-pressed:text-rain"
      >
        <svg
          aria-hidden="true"
          className={pending ? "motion-safe:animate-pulse" : undefined}
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        >
          <circle cx="12" cy="12" r="8" />
          <circle cx="12" cy="12" r="3" fill="currentColor" />
          <path d="M12 1v3m0 16v3M1 12h3m16 0h3" />
        </svg>
      </button>
      {pending && (
        <span role="alert" className="sr-only">
          Locatie zoeken…
        </span>
      )}
      {error && (
        <button
          type="button"
          onClick={() => setError("")}
          className="absolute top-full right-0 mt-1 flex w-56 cursor-pointer gap-2 glass p-2 text-left text-xs text-text"
        >
          <span role="alert">{error}</span>
          <span aria-label="Sluiten">×</span>
        </button>
      )}
    </div>
  );
}
