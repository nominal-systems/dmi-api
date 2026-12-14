import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Res, UseGuards } from '@nestjs/common'
import { Response } from 'express'
import { Organization } from '../common/decorators/organization.decorator'
import { ApiGuard } from '../common/guards/api.guard'
import { Organization as OrganizationEntity } from '../organizations/entities/organization.entity'
import { CreateIntegrationDto } from './dtos/create-integration.dto'
import { Integration } from './entities/integration.entity'
import { IntegrationActionAnswer, IntegrationsService } from './integrations.service'
import { organizationActor } from './constants/integration-log.constants'

@Controller('integrations')
@UseGuards(ApiGuard)
export class IntegrationsController {
  constructor (private readonly integrationsService: IntegrationsService) {
  }

  @Get()
  async getAllIntegrations (
    @Organization() organization: OrganizationEntity
  ): Promise<Integration[]> {
    return await this.integrationsService.findAll({
      where: {
        providerConfiguration: { organizationId: organization.id }
      }
    })
  }

  @Get(':id')
  async getIntegration (
    @Organization() organization: OrganizationEntity,
    @Param('id') id: string
  ): Promise<Integration> {
    return await this.integrationsService.findOne({
      options: {
        where: {
          id: id as any,
          providerConfiguration: { organizationId: organization.id }
        },
        relations: ['practice', 'providerConfiguration']
      }
    })
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createIntegration (
    @Organization() organization: OrganizationEntity,
    @Body() createIntegrationDto: CreateIntegrationDto
  ): Promise<Integration> {
    return await this.integrationsService.create(organization, createIntegrationDto)
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async updateIntegrationOptions (
    @Organization() organization: OrganizationEntity,
    @Param('id') integrationId: string,
    @Body() updateIntegration: Pick<CreateIntegrationDto, 'integrationOptions'>
  ): Promise<Integration> {
    return await this.integrationsService.update(
      organization,
      integrationId,
      updateIntegration,
      organizationActor(organization)
    )
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteIntegration (
    @Organization() organization: OrganizationEntity,
    @Param('id') integrationId: string
  ): Promise<void> {
    return await this.integrationsService.delete(organization, integrationId)
  }

  // 201, as the admin start and stop routes and this controller's restart answer, so a client written against them
  // sees the same status
  @Post(':id/start')
  @HttpCode(HttpStatus.CREATED)
  async startIntegration (
    @Organization() organization: OrganizationEntity,
    @Param('id') integrationId: string
  ): Promise<IntegrationActionAnswer> {
    return await this.integrationsService.startById(organization, integrationId)
  }

  @Post(':id/stop')
  @HttpCode(HttpStatus.CREATED)
  async stopIntegration (
    @Organization() organization: OrganizationEntity,
    @Param('id') integrationId: string
  ): Promise<IntegrationActionAnswer> {
    return await this.integrationsService.stopById(organization, integrationId)
  }

  @Post(':id/restart')
  @HttpCode(HttpStatus.OK)
  async restartIntegration (
    @Organization() organization: OrganizationEntity,
    @Res() res: Response,
    @Param('id') integrationId: string
  ): Promise<void> {
    const response = await this.integrationsService.restartById(organization, integrationId)
    if (response?.message === undefined) {
      res.status(201).send('Integration restarted')
    } else {
      res.status(400).send(response.message)
    }
  }
}
