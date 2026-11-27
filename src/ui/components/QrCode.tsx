import { useMemo } from "react";
import { encode } from "uqr";

/**
 * A QR code for text, drawn as SVG. It is decorative for screen readers:
 * the text it encodes is always shown next to it.
 */
export function QrCode({ text, size = 176 }: { text: string; size?: number }) {
  const { data, size: modules } = useMemo(
    () => encode(text, { ecc: "M", border: 2 }),
    [text],
  );
  // One path for all dark modules keeps the DOM small.
  const path = useMemo(() => {
    let d = "";
    data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return d;
  }, [data]);
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${modules} ${modules}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      // A QR code needs dark modules on a light background in every theme.
      className="rounded-md bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}
