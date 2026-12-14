import { IntegrationLogAction } from './constants/integration-log.constants'
import { ActivityLogIntegrationActions1797136800000 } from '../migrations/1797136800000-ActivityLogIntegrationActions'

describe('ActivityLogIntegrationActions1797136800000', () => {
  const migration = new ActivityLogIntegrationActions1797136800000()
  const queryRunner = { query: jest.fn() }
  const statements = (): string[] => queryRunner.query.mock.calls.map(([sql]) => sql as string)

  beforeEach(() => {
    queryRunner.query.mockReset()
  })

  it('adds create and update to the action enum, and indexes the log by createdAt and id', async () => {
    await migration.up(queryRunner as any)

    const enumStatement = statements().find((sql) => sql.includes('MODIFY COLUMN'))
    expect(enumStatement).toBe(
      "ALTER TABLE `integration_log_entry` MODIFY COLUMN `action` enum ('start', 'stop', 'restart', 'delete', 'create', 'update') NOT NULL",
    )
    for (const action of Object.values(IntegrationLogAction)) {
      expect(enumStatement).toContain(`'${action}'`)
    }
    expect(statements()).toContain(
      'CREATE INDEX `IDX_16ddb8ca43b2fc4aaf92416ae8` ON `integration_log_entry` (`createdAt`, `id`)',
    )
  })

  it('drops the index, removes new actions, and restores the four original actions', async () => {
    await migration.down(queryRunner as any)

    expect(statements()).toEqual([
      'DROP INDEX `IDX_16ddb8ca43b2fc4aaf92416ae8` ON `integration_log_entry`',
      "DELETE FROM `integration_log_entry` WHERE `action` IN ('create', 'update')",
      "ALTER TABLE `integration_log_entry` MODIFY COLUMN `action` enum ('start', 'stop', 'restart', 'delete') NOT NULL",
    ])
    const enumStatement = statements()[2]
    expect(enumStatement).not.toContain("'create'")
    expect(enumStatement).not.toContain("'update'")
  })
})
