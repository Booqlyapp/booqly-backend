'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('SupportTickets', 'adminLastReadAt', {
      type: Sequelize.DATE,
      allowNull: true,
      defaultValue: null,
    });
    // Existing threads start "caught up" so only new inbound replies badge.
    await queryInterface.sequelize.query(
      `UPDATE "SupportTickets" SET "adminLastReadAt" = COALESCE("updatedAt", NOW()) WHERE "adminLastReadAt" IS NULL`
    );
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('SupportTickets', 'adminLastReadAt');
  },
};
