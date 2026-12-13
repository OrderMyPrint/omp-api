import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { AdminLaunchController, SiteLaunchController } from "./launch.controllers";
import { LaunchService } from "./launch.service";

/** Coming-soon mode until launch (AD-SET launch card, SF coming-soon page). */
@Module({
  imports: [AuthModule],
  controllers: [SiteLaunchController, AdminLaunchController],
  providers: [LaunchService],
})
export class LaunchModule {}
