import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { OperationsModule } from "../operations/operations.module";
import { AdminArtworkController, ArtworkLinksController } from "./artwork.controllers";
import { ArtworkService } from "./artwork.service";

/** Artwork uploads, checks and review (AD-ART). */
@Module({
  imports: [AuthModule, OperationsModule],
  controllers: [AdminArtworkController, ArtworkLinksController],
  providers: [ArtworkService],
})
export class ArtworkModule {}
