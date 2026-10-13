import { createFileRoute } from "@tanstack/react-router";
import terms from "../../../../docs/legal/terms.md?raw";
import { LegalPage } from "../components/LegalPage";

export const Route = createFileRoute("/terms")({ component: () => <LegalPage markdown={terms} current="terms" /> });
