import { SourceLoc } from "./bytecode.js";
import { RuntimeError, asNumber, isNumVal } from "./ops.js";
import { NativeFn, QValue, V } from "./value.js";

export type InvokeFn = (callee: QValue, args: readonly QValue[], loc: SourceLoc) => QValue;

export interface PlotSeries {
  readonly kind: "curve" | "scatter" | "line";
  readonly label?: string;
  readonly points: ReadonlyArray<readonly [number, number] | null>;
}

export type PlotCommand =
  | { readonly action: "clear" }
  | { readonly action: "add"; readonly series: PlotSeries };

export type PlotCallback = (cmd: PlotCommand) => void;

const native = (name: string, fn: NativeFn): QValue => ({
  kind: "NativeFunc",
  name,
  fn,
});

function numArg(v: QValue | undefined, loc: SourceLoc): number {
  if (!v || !isNumVal(v)) {
    throw new RuntimeError("Expected numeric argument.", loc, "ValueError");
  }
  return asNumber(v);
}

function extractNumberArray(v: QValue | undefined, name: string, loc: SourceLoc): number[] {
  if (!v) throw new RuntimeError(`Missing '${name}' argument.`, loc, "ValueError");
  const items = v.kind === "List" ? v.elements : v.kind === "Vector" ? v.data : undefined;
  if (!items) {
    throw new RuntimeError(`'${name}' must be a List or Vector, got '${v.kind}'.`, loc, "ValueError");
  }
  return items.map((el) => {
    if (!isNumVal(el)) {
      throw new RuntimeError(`'${name}' elements must be numeric, got '${el.kind}'.`, loc, "ValueError");
    }
    return asNumber(el);
  });
}

function sampleRealFunc(
  fnVal: QValue,
  xMin: number,
  xMax: number,
  invoke: InvokeFn | undefined,
  loc: SourceLoc,
  samples = 400
): Array<readonly [number, number] | null> {
  if (!invoke) throw new RuntimeError("VM callback invocation unavailable.", loc, "Fatal");
  if (xMin >= xMax) {
    throw new RuntimeError(`Plot domain requires xMin < xMax, got [${xMin}, ${xMax}].`, loc, "MathError");
  }

  const pts: Array<readonly [number, number] | null> = [];
  const step = (xMax - xMin) / samples;

  for (let i = 0; i <= samples; i++) {
    const x = xMin + i * step;
    try {
      const res = invoke(fnVal, [V.double(x)], loc);
      if (!isNumVal(res)) {
        throw new RuntimeError(`Plot function must return a number, got '${res.kind}'.`, loc, "ValueError");
      }
      const y = asNumber(res);
      pts.push(Number.isFinite(y) ? [x, y] : null);
    } catch (err) {
      // Skip domain singularities (e.g. 1/0, sqrt(-1)), but never swallow Fatal guards
      if (err instanceof RuntimeError && err.errorKind === "MathError") {
        pts.push(null);
      } else {
        throw err;
      }
    }
  }
  return pts;
}

function sampleComplexFunc(
  fnVal: QValue,
  tMin: number,
  tMax: number,
  invoke: InvokeFn | undefined,
  loc: SourceLoc,
  samples = 400
): Array<readonly [number, number] | null> {
  if (!invoke) throw new RuntimeError("VM callback invocation unavailable.", loc, "Fatal");
  if (tMin >= tMax) {
    throw new RuntimeError(`Plot domain requires tMin < tMax, got [${tMin}, ${tMax}].`, loc, "MathError");
  }

  const pts: Array<readonly [number, number] | null> = [];
  const step = (tMax - tMin) / samples;

  for (let i = 0; i <= samples; i++) {
    const t = tMin + i * step;
    try {
      const res = invoke(fnVal, [V.double(t)], loc);
      const re = res.kind === "Complex" ? res.re : isNumVal(res) ? asNumber(res) : NaN;
      const im = res.kind === "Complex" ? res.im : 0;
      pts.push(Number.isFinite(re) && Number.isFinite(im) ? [re, im] : null);
    } catch (err) {
      if (err instanceof RuntimeError && err.errorKind === "MathError") {
        pts.push(null);
      } else {
        throw err;
      }
    }
  }
  return pts;
}

export function loadPlotModule(
  globals: Map<string, QValue>,
  invoke?: InvokeFn,
  onPlot?: PlotCallback
): void {
  const emit = (cmd: PlotCommand): void => {
    onPlot?.(cmd);
  };

  globals.set(
    "plot",
    native("plot", (args, callLoc) => {
      const xMin = numArg(args[1], callLoc);
      const xMax = numArg(args[2], callLoc);
      const points = sampleRealFunc(args[0], xMin, xMax, invoke, callLoc);
      emit({ action: "add", series: { kind: "curve", points } });
      return V.void;
    })
  );

  globals.set(
    "plotFunc",
    native("plotFunc", (args, callLoc) => {
      const points = sampleRealFunc(args[0], -10, 10, invoke, callLoc);
      emit({ action: "add", series: { kind: "curve", points } });
      return V.void;
    })
  );

  globals.set(
    "plotComplex",
    native("plotComplex", (args, callLoc) => {
      const tMin = numArg(args[1], callLoc);
      const tMax = numArg(args[2], callLoc);
      const points = sampleComplexFunc(args[0], tMin, tMax, invoke, callLoc);
      emit({ action: "add", series: { kind: "curve", points } });
      return V.void;
    })
  );

  const makePointPlot = (kind: "scatter" | "line") =>
    native(kind, (args, callLoc) => {
      const xs = extractNumberArray(args[0], "xs", callLoc);
      const ys = extractNumberArray(args[1], "ys", callLoc);
      if (xs.length !== ys.length) {
        throw new RuntimeError(
          `'${kind}' requires equal-length xs and ys (${xs.length} vs ${ys.length}).`,
          callLoc,
          "ValueError"
        );
      }
      const points: Array<readonly [number, number]> = [];
      for (let i = 0; i < xs.length; i++) {
        if (Number.isFinite(xs[i]) && Number.isFinite(ys[i])) {
          points.push([xs[i], ys[i]]);
        }
      }
      emit({ action: "add", series: { kind, points } });
      return V.void;
    });

  globals.set("scatter", makePointPlot("scatter"));
  globals.set("plotLine", makePointPlot("line"));

  globals.set(
    "clearPlot",
    native("clearPlot", () => {
      emit({ action: "clear" });
      return V.void;
    })
  );
}
