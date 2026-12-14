import { IntegrationsController } from './integrations.controller'
import { IntegrationsService } from './integrations.service'
import { Organization } from '../organizations/entities/organization.entity'
import { IntegrationActorType } from './constants/integration-log.constants'

describe('IntegrationsController (#435)', () => {
  const organization = { id: 'org-1', name: 'Org One' } as Organization
  const integrationsServiceMock = {
    create: jest.fn(),
    update: jest.fn(),
  }
  let integrationsController: IntegrationsController

  beforeEach(() => {
    integrationsServiceMock.create.mockReset()
    integrationsServiceMock.update.mockReset()
    integrationsController = new IntegrationsController(integrationsServiceMock as unknown as IntegrationsService)
  })

  it('creates an integration for the organization', async () => {
    const integration = { id: 'integration-id' }
    const dto = {
      practiceId: 'practice-id',
      providerConfigurationId: 'provider-configuration-id',
      integrationOptions: { username: 'clinic' },
    }
    integrationsServiceMock.create.mockResolvedValue(integration)

    await expect(integrationsController.createIntegration(organization, dto)).resolves.toBe(integration)

    expect(integrationsServiceMock.create).toHaveBeenCalledWith(organization, dto)
  })

  it('updates an integration with the organization as the actor', async () => {
    const update = { integrationOptions: { username: 'clinic' } }
    const updated = { id: 'integration-id' }
    integrationsServiceMock.update.mockResolvedValue(updated)

    await expect(
      integrationsController.updateIntegrationOptions(organization, 'integration-id', update),
    ).resolves.toBe(updated)

    expect(integrationsServiceMock.update).toHaveBeenCalledWith(organization, 'integration-id', update, {
      type: IntegrationActorType.ORGANIZATION,
      name: 'Org One',
    })
  })
})
