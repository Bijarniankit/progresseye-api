import { Module } from "@nestjs/common";
import { S3StorageService } from "../../infra/storage/s3-storage.service";
import { IdentityModule } from "../identity/identity.module";
import { PeopleService } from "./application/people.service";
import { PeopleController } from "./http/people.controller";
import { PhotoQueueService } from "./infra/photo-worker.processor";

@Module({
  imports: [IdentityModule],
  controllers: [PeopleController],
  providers: [PeopleService, S3StorageService, PhotoQueueService],
  exports: [PeopleService],
})
export class PeopleModule {}
