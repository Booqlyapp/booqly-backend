'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('Appointments', 'tipAmount', {
      type: Sequelize.DECIMAL(10, 2),
      allowNull: true,
      defaultValue: null,
    });
    await queryInterface.addColumn('Appointments', 'tipPaymentIntentId', {
      type: Sequelize.STRING,
      allowNull: true,
      defaultValue: null,
    });
    await queryInterface.addColumn('Appointments', 'tipPaidAt', {
      type: Sequelize.DATE,
      allowNull: true,
      defaultValue: null,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('Appointments', 'tipPaidAt');
    await queryInterface.removeColumn('Appointments', 'tipPaymentIntentId');
    await queryInterface.removeColumn('Appointments', 'tipAmount');
  },
};
