import { Global, Module } from '@nestjs/common'
import { PrismaModule } from '@/infrastructure/prisma/prisma.module'
import { StashBalanceService } from '@/modules/stash/stash-balance.service'

@Global()
@Module({
  imports: [PrismaModule],
  providers: [StashBalanceService],
  exports: [StashBalanceService],
})
export class StashModule {}
