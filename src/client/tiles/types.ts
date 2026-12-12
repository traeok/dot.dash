import type { MachineState, TileSpec } from "../../shared/types";

export interface VitalsProps {
  spec: TileSpec;
  machine: MachineState;
  /** The chart window, ending at the machine's latest sample. */
  from: number;
  to: number;
  range: number;
  order: number;
}
