"use strict";

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    // Keep legacy paypal values; add Google Pay for store-compliant wallets.
    await queryInterface.sequelize.query(
      `ALTER TYPE "enum_Appointments_paymentMethod" ADD VALUE IF NOT EXISTS 'google_pay';`
    );
  },

  async down() {
    // PostgreSQL cannot remove enum values safely; leave google_pay in place.
  },
};
