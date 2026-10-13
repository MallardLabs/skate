import { createFileRoute } from "@tanstack/react-router";
import privacy from "../../../../docs/legal/privacy.md?raw";
import { LegalPage } from "../components/LegalPage";

export const Route = createFileRoute("/privacy")({ component: () => <LegalPage markdown={privacy} current="privacy" /> });
