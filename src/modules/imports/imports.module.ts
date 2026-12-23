import { Module } from "@nestjs/common";
import { S3StorageService } from "../../infra/storage/s3-storage.service";
import { IdentityModule } from "../identity/identity.module";
import { PeopleModule } from "../people/people.module";
import { ImportsService } from "./application/imports.service";
import { ImportsController } from "./http/imports.controller";
import { ImportQueueService } from "./infra/import-worker.processor";

@Module({
  imports: [IdentityModule, PeopleModule],
  controllers: [ImportsController],
  providers: [ImportsService, S3StorageService, ImportQueueService],
  exports: [ImportsService],
})
export class ImportsModule {}
