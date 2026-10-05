import {
  authorizationTypedData,
  encodeMulticall,
  estimateBundleGas,
  tokenAbi,
  type Call,
  type SignedAuthorization,
  type SkateDeployment,
} from "@skate/sdk";
import { useCallback, useRef, useState } from "react";
import { maxUint256, parseSignature, type Address, type Hash, type PublicClient } from "viem";
import { useConfig } from "wagmi";
import {
  getAccount,
  sendTransaction,
  signTypedData,
  switchChain,
  waitForTransactionReceipt,
  writeContract,
} from "wagmi/actions";
import { friendlyError } from "./errors";

export type StepStatus = "todo" | "wallet" | "pending" | "done" | "error";

export interface TxStep {
  id: "approve" | "authorize" | "submit";
  label: string;
  hint: string;
  status: StepStatus;
  hash?: Hash;
  error?: string;
}

export interface ApproveNeed {
  token: Address;
  symbol: string;
  amount: bigint;
  unlimited: boolean;
}

export interface BundleJob {
  deployment: SkateDeployment;
  chainId: number;
  user: Address;
  client: PublicClient;
  /** Set when the deposit token's allowance to GeneralAdapter1 is short. */
  approve?: ApproveNeed;
  /** Morpho nonce, set when GeneralAdapter1 isn't authorized yet; the signature rides inside the bundle. */
  authorizeNonce?: bigint;
  /**
   * Builds the bundle once the (optional) authorization signature is known. May re-read chain state and re-plan, so
   * the amounts are fresh at send time rather than when the user first looked at the preview.
   */
  build: (authorization?: SignedAuthorization) => Call[] | Promise<Call[]>;
  submitLabel: string;
}

export function planSteps(job: Pick<BundleJob, "approve" | "authorizeNonce" | "submitLabel">): TxStep[] {
  const steps: TxStep[] = [];
  if (job.approve) {
    steps.push({
      id: "approve",
      label: `Approve ${job.approve.symbol}`,
      hint: job.approve.unlimited ? "Unlimited approval, asked once" : "Approves exactly this deposit",
      status: "todo",
    });
  }
  if (job.authorizeNonce !== undefined) {
    steps.push({
      id: "authorize",
      label: "Sign Morpho authorization",
      hint: "A free signature, no gas. Lets Skate's adapter manage this position for you.",
      status: "todo",
    });
  }
  steps.push({ id: "submit", label: job.submitLabel, hint: "One transaction through Morpho Bundler3", status: "todo" });
  return steps;
}

/** Runs approve → sign → bundle, tracking each step's status for the stepper. */
export function useBundleRunner(onSuccess?: () => void) {
  const config = useConfig();
  const [steps, setSteps] = useState<TxStep[] | null>(null);
  const [running, setRunning] = useState(false);
  const busy = useRef(false);

  const patch = useCallback(
    (id: TxStep["id"], p: Partial<TxStep>) =>
      setSteps((s) => s?.map((x) => (x.id === id ? { ...x, ...p } : x)) ?? null),
    [],
  );

  const reset = useCallback(() => setSteps(null), []);

  const run = useCallback(
    async (job: BundleJob): Promise<Hash | null> => {
      if (busy.current) return null;
      busy.current = true;
      setRunning(true);
      setSteps(planSteps(job));
      let current: TxStep["id"] = job.approve ? "approve" : job.authorizeNonce !== undefined ? "authorize" : "submit";
      const chainId = job.chainId as (typeof config)["chains"][number]["id"];
      try {
        if (getAccount(config).chainId !== job.chainId) await switchChain(config, { chainId });

        if (job.approve) {
          current = "approve";
          patch("approve", { status: "wallet" });
          const hash = await writeContract(config, {
            address: job.approve.token,
            abi: tokenAbi,
            functionName: "approve",
            args: [job.deployment.generalAdapter1, job.approve.unlimited ? maxUint256 : job.approve.amount],
            chainId,
          });
          patch("approve", { status: "pending", hash });
          const r = await waitForTransactionReceipt(config, { hash, chainId });
          if (r.status !== "success") throw new Error("The approval transaction reverted.");
          patch("approve", { status: "done" });
        }

        let authorization: SignedAuthorization | undefined;
        if (job.authorizeNonce !== undefined) {
          current = "authorize";
          patch("authorize", { status: "wallet" });
          const message = {
            authorizer: job.user,
            authorized: job.deployment.generalAdapter1,
            isAuthorized: true,
            nonce: job.authorizeNonce,
            deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
          };
          const typed = authorizationTypedData({ chainId: job.chainId, morpho: job.deployment.morpho, ...message });
          const sig = await signTypedData(config, typed);
          const { r, s, v, yParity } = parseSignature(sig);
          authorization = { authorization: message, signature: { v: Number(v ?? BigInt(yParity + 27)), r, s } };
          patch("authorize", { status: "done" });
        }

        current = "submit";
        patch("submit", { status: "wallet" });
        const bundle = await job.build(authorization);
        // estimateBundleGas simulates (a revert surfaces its reason here) and pads the estimate by 30%.
        const gas = await estimateBundleGas(job.client, job.user, job.deployment.bundler3, bundle);
        const hash = await sendTransaction(config, {
          to: job.deployment.bundler3,
          data: encodeMulticall(bundle),
          gas,
          chainId,
        });
        patch("submit", { status: "pending", hash });
        const r = await waitForTransactionReceipt(config, { hash, chainId });
        if (r.status !== "success") throw new Error("The transaction reverted on-chain.");
        patch("submit", { status: "done" });
        onSuccess?.();
        return hash;
      } catch (e) {
        console.warn("[skate] transaction step failed", e);
        patch(current, { status: "error", error: friendlyError(e) });
        return null;
      } finally {
        busy.current = false;
        setRunning(false);
      }
    },
    [config, onSuccess, patch],
  );

  return { steps, running, run, reset };
}

export interface SimpleTxState {
  status: StepStatus;
  hash?: Hash;
  error?: string;
}

/** A single faucet() call with the same status model as the stepper. */
export function useFaucetTx(onSuccess?: () => void) {
  const config = useConfig();
  const [state, setState] = useState<SimpleTxState>({ status: "todo" });
  const send = useCallback(
    async (token: Address, chainIdNum: number) => {
      const chainId = chainIdNum as (typeof config)["chains"][number]["id"];
      setState({ status: "wallet" });
      try {
        if (getAccount(config).chainId !== chainIdNum) await switchChain(config, { chainId });
        const hash = await writeContract(config, { address: token, abi: tokenAbi, functionName: "faucet", chainId });
        setState({ status: "pending", hash });
        const r = await waitForTransactionReceipt(config, { hash, chainId });
        if (r.status !== "success") throw new Error("The faucet transaction reverted.");
        setState({ status: "done", hash });
        onSuccess?.();
      } catch (e) {
        console.warn("[skate] faucet failed", e);
        setState({ status: "error", error: friendlyError(e) });
      }
    },
    [config, onSuccess],
  );
  return { ...state, send };
}
