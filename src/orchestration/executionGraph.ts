/**
 * Execution-graph planner — agent task DAG planning with hard guarantees:
 *   - duplicate node IDs are rejected,
 *   - dependencies on unknown nodes are rejected,
 *   - dependency cycles are detected and reported with the cycle path,
 *   - the plan is dependency-ordered (every node after its dependencies),
 *     grouped into parallel waves.
 *
 * The pasted spec described this planner in Rust. This repo is
 * TypeScript, so the identical rules are implemented here; a future Rust
 * port must carry the same guarantees (duplicate rejection, cycle
 * detection, dependency ordering) and the same test cases.
 */

export interface GraphNode {
  readonly id: string;
  readonly dependsOn: readonly string[];
}

export interface ExecutionPlan {
  /** Flat dependency order (stable: input order breaks ties). */
  readonly order: readonly string[];
  /** Parallel waves: nodes in a wave depend only on earlier waves. */
  readonly waves: readonly (readonly string[])[];
}

export class DuplicateNodeError extends Error {
  public constructor(id: string) {
    super(`duplicate execution-graph node id: ${id}`);
    this.name = "DuplicateNodeError";
  }
}

export class UnknownDependencyError extends Error {
  public constructor(nodeId: string, dependencyId: string) {
    super(`node ${nodeId} depends on unknown node ${dependencyId}`);
    this.name = "UnknownDependencyError";
  }
}

export class CycleError extends Error {
  public readonly cycle: readonly string[];

  public constructor(cycle: readonly string[]) {
    super(`dependency cycle detected: ${cycle.join(" -> ")}`);
    this.name = "CycleError";
    this.cycle = cycle;
  }
}

function findCycle(
  nodes: ReadonlyMap<string, GraphNode>,
  remaining: ReadonlySet<string>,
): string[] {
  // DFS over the unplanned subgraph to extract one concrete cycle path.
  const visiting: string[] = [];
  const visited = new Set<string>();

  const visit = (id: string): string[] | undefined => {
    const cycleStart = visiting.indexOf(id);
    if (cycleStart >= 0) {
      return [...visiting.slice(cycleStart), id];
    }
    if (visited.has(id)) {
      return undefined;
    }
    visiting.push(id);
    const node = nodes.get(id);
    if (node !== undefined) {
      for (const dependency of node.dependsOn) {
        if (remaining.has(dependency)) {
          const found = visit(dependency);
          if (found !== undefined) {
            return found;
          }
        }
      }
    }
    visiting.pop();
    visited.add(id);
    return undefined;
  };

  for (const id of remaining) {
    const found = visit(id);
    if (found !== undefined) {
      return found;
    }
  }
  return [...remaining];
}

export function planExecution(nodes: readonly GraphNode[]): ExecutionPlan {
  const byId = new Map<string, GraphNode>();
  for (const node of nodes) {
    if (node.id.trim() === "") {
      throw new DuplicateNodeError("(empty id)");
    }
    if (byId.has(node.id)) {
      throw new DuplicateNodeError(node.id);
    }
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (!byId.has(dependency)) {
        throw new UnknownDependencyError(node.id, dependency);
      }
    }
  }

  const planned = new Set<string>();
  const order: string[] = [];
  const waves: string[][] = [];

  while (planned.size < nodes.length) {
    const wave = nodes
      .filter(
        (node) =>
          !planned.has(node.id) &&
          node.dependsOn.every((dependency) => planned.has(dependency)),
      )
      .map((node) => node.id);
    if (wave.length === 0) {
      const remaining = new Set(
        nodes.filter((node) => !planned.has(node.id)).map((node) => node.id),
      );
      throw new CycleError(findCycle(byId, remaining));
    }
    for (const id of wave) {
      planned.add(id);
      order.push(id);
    }
    waves.push(wave);
  }

  return { order, waves };
}
