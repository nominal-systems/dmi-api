import { MigrationInterface, QueryRunner } from 'typeorm'

/** The activity log (#435): create and update join the actions an integration log records, read globally by date. */
export class ActivityLogIntegrationActions1797136800000 implements MigrationInterface {
  name = 'ActivityLogIntegrationActions1797136800000'

  public async up (queryRunner: QueryRunner): Promise<void> {
    // Appended, so the existing rows keep their ordinal position in the enum
    await queryRunner.query(
      `ALTER TABLE \`integration_log_entry\` MODIFY COLUMN \`action\` enum ('start', 'stop', 'restart', 'delete', 'create', 'update') NOT NULL`,
    )
    await queryRunner.query(
      'CREATE INDEX `IDX_16ddb8ca43b2fc4aaf92416ae8` ON `integration_log_entry` (`createdAt`, `id`)',
    )
  }

  public async down (queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX `IDX_16ddb8ca43b2fc4aaf92416ae8` ON `integration_log_entry`')
    // Narrowing the enum fails in MySQL strict mode while rows with the new actions exist
    await queryRunner.query(
      "DELETE FROM `integration_log_entry` WHERE `action` IN ('create', 'update')",
    )
    await queryRunner.query(
      `ALTER TABLE \`integration_log_entry\` MODIFY COLUMN \`action\` enum ('start', 'stop', 'restart', 'delete') NOT NULL`,
    )
  }
}
