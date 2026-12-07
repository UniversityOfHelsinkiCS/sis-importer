const { STRING } = require('sequelize')

module.exports = {
  up: async queryInterface => {
    await queryInterface.addColumn('course_units', 'document_state', STRING)
  },
  down: async queryInterface => {
    await queryInterface.removeColumn('course_units', 'document_state')
  }
}
