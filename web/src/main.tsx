import { startCheckedWorkspace } from "@/services/diagnostics/startup-preflight";

void startCheckedWorkspace(() => import("./bootstrap-workspace").then((module) => module.startApplication()));
