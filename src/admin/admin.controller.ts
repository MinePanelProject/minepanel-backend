import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Roles } from 'src/common/decorators/roles.decorator';
import { type ModPermissionRow } from 'src/db/schema';
import { type PublicUser } from 'src/users/public-user';
import { AdminService } from './admin.service';
import { AdminPermissionParamDto } from './dto/admin-permission-param.dto';
import { GrantModPermissionDto } from './dto/grant-mod-permission.dto';
import { ListUsersQueryDto } from './dto/list-users-query.dto';
import { UpdateUserRoleDto } from './dto/update-user-role.dto';
import { UpdateUserStatusDto } from './dto/update-user-status.dto';
import { UserParamDto } from './dto/user-param.dto';

@ApiTags('admin')
@Roles('ADMIN')
@Controller('admin')
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('users')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List users, optionally filtered by status or role' })
  async listUsers(@Query() query: ListUsersQueryDto): Promise<PublicUser[]> {
    return this.adminService.listUsers(query);
  }

  @Patch('users/:id/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update a user status (approve, ban, unban)' })
  async updateStatus(
    @Param() params: UserParamDto,
    @Body() body: UpdateUserStatusDto,
    @Req() req: Request,
  ): Promise<PublicUser> {
    return this.adminService.updateStatus(params.id, body.status, this.extractUserId(req));
  }

  @Patch('users/:id/role')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update a user role (ADMIN, MOD, USER)' })
  async updateRole(
    @Param() params: UserParamDto,
    @Body() body: UpdateUserRoleDto,
    @Req() req: Request,
  ): Promise<PublicUser> {
    return this.adminService.updateRole(params.id, body.role, this.extractUserId(req));
  }

  @Post('users/:id/reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset a user password to a single-use temporary password' })
  async resetPassword(
    @Param() params: UserParamDto,
    @Req() req: Request,
  ): Promise<{ tempPassword: string }> {
    return this.adminService.resetPassword(params.id, this.extractUserId(req));
  }

  @Delete('users/:id/2fa')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove two-factor authentication (emergency recovery)' })
  async removeTwoFactor(@Param() params: UserParamDto, @Req() req: Request): Promise<PublicUser> {
    return this.adminService.removeTwoFactor(params.id, this.extractUserId(req));
  }

  @Get('users/:id/permissions')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List MOD permission grants for a user' })
  async listPermissions(@Param() params: UserParamDto): Promise<ModPermissionRow[]> {
    return this.adminService.listModPermissions(params.id);
  }

  @Post('users/:id/permissions')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Grant a MOD permission (global or scoped to a server)' })
  async grantPermission(
    @Param() params: UserParamDto,
    @Body() body: GrantModPermissionDto,
    @Req() req: Request,
  ): Promise<ModPermissionRow> {
    return this.adminService.grantModPermission(params.id, body, this.extractUserId(req));
  }

  @Delete('users/:id/permissions/:permId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke a MOD permission grant' })
  async revokePermission(
    @Param() params: AdminPermissionParamDto,
    @Req() req: Request,
  ): Promise<void> {
    return this.adminService.revokeModPermission(params.id, params.permId, this.extractUserId(req));
  }

  private extractUserId(req: Request): string {
    // SAFETY: JwtAuthGuard sets Express Request.user before role-guarded handlers.
    const user = req.user as { id?: string } | undefined;
    if (!user?.id) {
      throw new UnauthorizedException();
    }
    return user.id;
  }
}
