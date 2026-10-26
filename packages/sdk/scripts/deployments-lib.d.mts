import type { RawDeployment } from "../src/deployments";

export interface DeploymentFile {
  file: string;
  chainId: number;
  json: Record<string, unknown>;
  /** Git ignores it: a local chain a clean clone doesn't have. */
  local: boolean;
}

export function deploymentFiles(dir: string, o: { local: boolean }): DeploymentFile[];
export function checkDeployBlock(dir: string, f: DeploymentFile): void;
export function toRawDeployment(file: string, json: Record<string, unknown>): RawDeployment;
export function renderGenerated(entries: RawDeployment[]): string;
