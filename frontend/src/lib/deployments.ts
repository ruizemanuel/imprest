import { type AccountDeployment, accountFromJson } from "imprest-off-chain";

import demo from "../../../deployments/preprod/demo.json";
import open from "../../../deployments/preprod/open.json";
import type { DeployedName } from "./account-names";

export const DEPLOYED: Readonly<Record<DeployedName, AccountDeployment>> = Object.freeze({
  demo: accountFromJson(JSON.stringify(demo)),
  open: accountFromJson(JSON.stringify(open)),
});
