import { AsyncLocalStorage } from "node:async_hooks";
import { Injectable } from "@nestjs/common";
import type { AuditedEntity } from "./audit-allowlist";

export interface AuditContextPayload {
  entity: AuditedEntity;
  action: string;
  resourceId?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

interface AuditContextStore {
  data?: AuditContextPayload;
}

@Injectable()
export class AuditContextService {
  private readonly als = new AsyncLocalStorage<AuditContextStore>();

  run<T>(fn: () => T): T {
    return this.als.run({}, fn);
  }

  setAuditContext(data: AuditContextPayload): void {
    const store = this.als.getStore();
    if (store) {
      store.data = data;
    }
  }

  getAuditContext(): AuditContextPayload | undefined {
    return this.als.getStore()?.data;
  }
}
