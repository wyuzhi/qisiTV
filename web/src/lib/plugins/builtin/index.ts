import { syncActiveClientPlugins } from "../plugin-client-loader";
import { registerDirector3DPlugin } from "./director-3d-plugin";

// Register bundled optional application plugins before syncing active client plugins.
registerDirector3DPlugin();

// Start loading enabled client packages immediately once the client boots.
syncActiveClientPlugins();
