import { SetMetadata } from "@nestjs/common";

export const REQUIRED_PERMISSIONS_KEY = "requiredPermissions";
export const REQUIRED_ANY_PERMISSIONS_KEY = "requiredAnyPermissions";

export interface PermissionRequirement {
  action: string;
  resource: string;
  code: string;
}

/**
 * Declares that an endpoint requires a specific permission.
 * Accepts either:
 * 1. Action and Resource: @RequirePermission("read", "identity.role")
 * 2. Full Permission Code: @RequirePermission("identity.role.read")
 */
function parseRequirement(actionOrCode: string, resource?: string): PermissionRequirement {
  if (resource) {
    return {
      action: actionOrCode,
      resource,
      code: `${resource}.${actionOrCode}`,
    };
  }
  const parts = actionOrCode.split(".");
  if (parts.length >= 3) {
    const action = parts[parts.length - 1] ?? "manage";
    const res = parts.slice(0, -1).join(".");
    return {
      action,
      resource: res,
      code: actionOrCode,
    };
  }
  return {
    action: actionOrCode,
    resource: "all",
    code: actionOrCode,
  };
}

/**
 * Declares that an endpoint requires a specific permission.
 * Accepts either:
 * 1. Action and Resource: @RequirePermission("read", "identity.role")
 * 2. Full Permission Code: @RequirePermission("identity.role.read")
 */
export function RequirePermission(actionOrCode: string, resource?: string) {
  return SetMetadata(REQUIRED_PERMISSIONS_KEY, [parseRequirement(actionOrCode, resource)]);
}

/**
 * Declares that an endpoint requires at least one of the listed permissions.
 */
export function RequireAnyPermission(...codes: string[]) {
  return SetMetadata(
    REQUIRED_ANY_PERMISSIONS_KEY,
    codes.map((code) => parseRequirement(code)),
  );
}

/**
 * Declares that an endpoint requires multiple permissions (all must be satisfied).
 */
export function RequirePermissions(...requirements: PermissionRequirement[]) {
  return SetMetadata(REQUIRED_PERMISSIONS_KEY, requirements);
}
