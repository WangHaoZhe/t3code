/*---------------------------------------------------------------------------------------------
 * Ported from Microsoft VS Code (MIT License)
 * Source: src/vs/workbench/contrib/scm/browser/scmHistory.ts
 *--------------------------------------------------------------------------------------------*/

import type { VcsHistoryCommit } from "@t3tools/contracts";

export const SWIMLANE_HEIGHT = 22;
export const SWIMLANE_WIDTH = 11;
export const SWIMLANE_CURVE_RADIUS = 5;
export const CIRCLE_RADIUS = 4;
export const CIRCLE_STROKE_WIDTH = 2;

export const HISTORY_ITEM_REF_COLOR = "#3b82f6";
export const HISTORY_ITEM_REMOTE_REF_COLOR = "#b066d9";

export const GRAPH_COLOR_REGISTRY = [
  "#FFB000",
  "#DC267F",
  "#994F00",
  "#40B0A6",
  "#B66DFF",
] as const;

export interface HistoryGraphNode {
  readonly id: string;
  readonly color: string;
}

export interface HistoryItemViewModel {
  readonly commit: VcsHistoryCommit;
  readonly kind: "HEAD" | "node";
  readonly inputSwimlanes: ReadonlyArray<HistoryGraphNode>;
  readonly outputSwimlanes: ReadonlyArray<HistoryGraphNode>;
}

function rot(index: number, modulo: number): number {
  return (modulo + (index % modulo)) % modulo;
}

function findLastIndex(nodes: ReadonlyArray<HistoryGraphNode>, id: string): number {
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i]?.id === id) return i;
  }
  return -1;
}

function getLabelColor(commit: VcsHistoryCommit): string | undefined {
  for (const ref of commit.references) {
    if (ref.isHead) return HISTORY_ITEM_REF_COLOR;
    if (ref.isRemote) return HISTORY_ITEM_REMOTE_REF_COLOR;
  }
  return undefined;
}

/**
 * Computes VS Code-compatible swimlane layout for a topologically ordered commit list.
 */
export function buildHistoryGraphViewModels(
  commits: ReadonlyArray<VcsHistoryCommit>,
  headRevision: string | null,
): HistoryItemViewModel[] {
  let colorIndex = -1;
  const viewModels: HistoryItemViewModel[] = [];

  for (const commit of commits) {
    const kind = commit.id === headRevision ? "HEAD" : "node";
    const previousOutput = viewModels.at(-1)?.outputSwimlanes ?? [];
    const inputSwimlanes: HistoryGraphNode[] = previousOutput.map((n) => ({ ...n }));
    const outputSwimlanes: HistoryGraphNode[] = [];

    let firstParentAdded = false;

    if (commit.parentIds.length > 0) {
      const firstParent = commit.parentIds[0]!;
      for (const node of inputSwimlanes) {
        if (node.id === commit.id) {
          if (!firstParentAdded) {
            outputSwimlanes.push({
              id: firstParent,
              color: getLabelColor(commit) ?? node.color,
            });
            firstParentAdded = true;
          }
          continue;
        }
        outputSwimlanes.push({ ...node });
      }
    }

    for (let i = firstParentAdded ? 1 : 0; i < commit.parentIds.length; i++) {
      const parentId = commit.parentIds[i]!;
      let color: string | undefined;

      if (i === 0) {
        color = getLabelColor(commit);
      } else {
        const parentCommit = commits.find((c) => c.id === parentId);
        color = parentCommit ? getLabelColor(parentCommit) : undefined;
      }

      if (!color) {
        colorIndex = rot(colorIndex + 1, GRAPH_COLOR_REGISTRY.length);
        color = GRAPH_COLOR_REGISTRY[colorIndex]!;
      }

      outputSwimlanes.push({ id: parentId, color });
    }

    viewModels.push({
      commit,
      kind,
      inputSwimlanes,
      outputSwimlanes,
    });
  }

  return viewModels;
}

export interface GraphSvgPath {
  readonly d: string;
  readonly stroke: string;
  readonly strokeWidth: number;
}

export interface GraphSvgCircle {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly fill: string;
  readonly stroke?: string;
  readonly strokeWidth?: number;
}

export interface GraphSvgGeometry {
  readonly width: number;
  readonly height: number;
  readonly paths: ReadonlyArray<GraphSvgPath>;
  readonly circles: ReadonlyArray<GraphSvgCircle>;
}

/**
 * Port of VS Code's `renderSCMHistoryItemGraph` returning declarative SVG primitives for React.
 */
export function computeHistoryRowGeometry(vm: HistoryItemViewModel): GraphSvgGeometry {
  const { commit, inputSwimlanes, outputSwimlanes } = vm;
  const inputIndex = inputSwimlanes.findIndex((n) => n.id === commit.id);
  const circleIndex = inputIndex !== -1 ? inputIndex : inputSwimlanes.length;
  const circleColor =
    circleIndex < outputSwimlanes.length
      ? outputSwimlanes[circleIndex]!.color
      : circleIndex < inputSwimlanes.length
        ? inputSwimlanes[circleIndex]!.color
        : HISTORY_ITEM_REF_COLOR;

  const paths: GraphSvgPath[] = [];
  let outputSwimlaneIndex = 0;

  for (let index = 0; index < inputSwimlanes.length; index++) {
    const node = inputSwimlanes[index]!;
    if (node.id === commit.id) {
      if (index !== circleIndex) {
        const d = [
          `M ${SWIMLANE_WIDTH * (index + 1)} 0`,
          `A ${SWIMLANE_WIDTH} ${SWIMLANE_WIDTH} 0 0 1 ${SWIMLANE_WIDTH * index} ${SWIMLANE_WIDTH}`,
          `H ${SWIMLANE_WIDTH * (circleIndex + 1)}`,
        ].join(" ");
        paths.push({ d, stroke: node.color, strokeWidth: 1.5 });
      } else {
        outputSwimlaneIndex++;
      }
    } else if (
      outputSwimlaneIndex < outputSwimlanes.length &&
      node.id === outputSwimlanes[outputSwimlaneIndex]!.id
    ) {
      if (index === outputSwimlaneIndex) {
        paths.push({
          d: `M ${SWIMLANE_WIDTH * (index + 1)} 0 V ${SWIMLANE_HEIGHT}`,
          stroke: node.color,
          strokeWidth: 1.5,
        });
      } else {
        const d = [
          `M ${SWIMLANE_WIDTH * (index + 1)} 0`,
          `V 6`,
          `A ${SWIMLANE_CURVE_RADIUS} ${SWIMLANE_CURVE_RADIUS} 0 0 1 ${SWIMLANE_WIDTH * (index + 1) - SWIMLANE_CURVE_RADIUS} ${SWIMLANE_HEIGHT / 2}`,
          `H ${SWIMLANE_WIDTH * (outputSwimlaneIndex + 1) + SWIMLANE_CURVE_RADIUS}`,
          `A ${SWIMLANE_CURVE_RADIUS} ${SWIMLANE_CURVE_RADIUS} 0 0 0 ${SWIMLANE_WIDTH * (outputSwimlaneIndex + 1)} ${SWIMLANE_HEIGHT / 2 + SWIMLANE_CURVE_RADIUS}`,
          `V ${SWIMLANE_HEIGHT}`,
        ].join(" ");
        paths.push({ d, stroke: node.color, strokeWidth: 1.5 });
      }
      outputSwimlaneIndex++;
    }
  }

  // Secondary parent(s) (merge curves)
  for (let i = 1; i < commit.parentIds.length; i++) {
    const parentOutputIndex = findLastIndex(outputSwimlanes, commit.parentIds[i]!);
    if (parentOutputIndex === -1) continue;
    const d = [
      `M ${SWIMLANE_WIDTH * parentOutputIndex} ${SWIMLANE_HEIGHT / 2}`,
      `A ${SWIMLANE_WIDTH} ${SWIMLANE_WIDTH} 0 0 1 ${SWIMLANE_WIDTH * (parentOutputIndex + 1)} ${SWIMLANE_HEIGHT}`,
      `M ${SWIMLANE_WIDTH * parentOutputIndex} ${SWIMLANE_HEIGHT / 2}`,
      `H ${SWIMLANE_WIDTH * (circleIndex + 1)}`,
    ].join(" ");
    paths.push({ d, stroke: outputSwimlanes[parentOutputIndex]!.color, strokeWidth: 1.5 });
  }

  // Vertical segment into commit dot
  if (inputIndex !== -1) {
    paths.push({
      d: `M ${SWIMLANE_WIDTH * (circleIndex + 1)} 0 V ${SWIMLANE_HEIGHT / 2}`,
      stroke: inputSwimlanes[inputIndex]!.color,
      strokeWidth: 1.5,
    });
  }

  // Vertical segment out of commit dot
  if (commit.parentIds.length > 0) {
    paths.push({
      d: `M ${SWIMLANE_WIDTH * (circleIndex + 1)} ${SWIMLANE_HEIGHT / 2} V ${SWIMLANE_HEIGHT}`,
      stroke: circleColor,
      strokeWidth: 1.5,
    });
  }

  const cx = SWIMLANE_WIDTH * (circleIndex + 1);
  const cy = SWIMLANE_WIDTH;
  const circles: GraphSvgCircle[] = [];

  if (vm.kind === "HEAD") {
    circles.push({
      cx,
      cy,
      r: CIRCLE_RADIUS + 1,
      fill: "var(--color-sidebar, #18181b)",
      stroke: circleColor,
      strokeWidth: CIRCLE_STROKE_WIDTH,
    });
  } else if (commit.parentIds.length > 1) {
    circles.push({
      cx,
      cy,
      r: CIRCLE_RADIUS + 0.5,
      fill: "var(--color-sidebar, #18181b)",
      stroke: circleColor,
      strokeWidth: 1.5,
    });
    circles.push({ cx, cy, r: 1.8, fill: circleColor });
  } else {
    circles.push({ cx, cy, r: CIRCLE_RADIUS - 0.5, fill: circleColor });
  }

  const width =
    SWIMLANE_WIDTH * (Math.max(inputSwimlanes.length, outputSwimlanes.length, 1) + 1);

  return { width, height: SWIMLANE_HEIGHT, paths, circles };
}
