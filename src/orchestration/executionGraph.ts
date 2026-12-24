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
  // Iterative DFS over the unplanned subgraph (recursion would stack-
  // overflow on a deep chain instead of reporting the cycle).
  const visited = new Set<string>();
  for (const startId of remaining) {
    if (visited.has(startId)) continue;
    const stack: { id: string; nextDep: number }[] = [{ id: startId, nextDep: 0 }];
    const path: string[] = [startId];
    const inPath = new Set<string>([startId]);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as { id: string; nextDep: number };
      const node = nodes.get(frame.id);
      const deps = (node?.dependsOn ?? []).filter((d) => remaining.has(d));
      if (frame.nextDep < deps.length) {
        const dep = deps[frame.nextDep] as string;
        frame.nextDep += 1;
        if (inPath.has(dep)) {
          return [...path.slice(path.indexOf(dep)), dep];
        }
        if (!visited.has(dep)) {
          stack.push({ id: dep, nextDep: 0 });
          path.push(dep);
          inPath.add(dep);
        }
      } else {
        stack.pop();
        path.pop();
        inPath.delete(frame.id);
        visited.add(frame.id);
      }
    }
  }
  return [...remaining];
}

export const MAX_GRAPH_NODES = 10_000;

export function planExecution(nodes: readonly GraphNode[]): ExecutionPlan {
  if (nodes.length > MAX_GRAPH_NODES) {
    throw new Error(`execution graph too large: ${nodes.length} > ${MAX_GRAPH_NODES} nodes`);
  }
  const byId = new Map<string, GraphNode>();
  const inputIndex = new Map<string, number>();
  nodes.forEach((node, i) => {
    if (typeof node.id !== "string" || node.id.trim() === "") {
      throw new DuplicateNodeError("(empty id)");
    }
    if (byId.has(node.id)) {
      throw new DuplicateNodeError(node.id);
    }
    byId.set(node.id, node);
    inputIndex.set(node.id, i);
  });
  // Kahn's algorithm O(nodes + edges); waves preserve input order.
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    const deps = [...new Set(node.dependsOn)];
    for (const dependency of deps) {
      if (!byId.has(dependency)) {
        throw new UnknownDependencyError(node.id, dependency);
      }
      const list = dependents.get(dependency) ?? [];
      list.push(node.id);
      dependents.set(dependency, list);
    }
    indegree.set(node.id, deps.length);
  }
  const order: string[] = [];
  const waves: string[][] = [];
  let wave = nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  while (wave.length > 0) {
    waves.push(wave);
    order.push(...wave);
    const next: string[] = [];
    for (const id of wave) {
      for (const dependent of dependents.get(id) ?? []) {
        const remaining = (indegree.get(dependent) ?? 0) - 1;
        indegree.set(dependent, remaining);
        if (remaining === 0) next.push(dependent);
      }
    }
    next.sort((a, b) => (inputIndex.get(a) ?? 0) - (inputIndex.get(b) ?? 0));
    wave = next;
  }
  if (order.length < nodes.length) {
    const planned = new Set(order);
    const remaining = new Set(
      nodes.filter((node) => !planned.has(node.id)).map((node) => node.id),
    );
    throw new CycleError(findCycle(byId, remaining));
  }
  return { order, waves };
}
