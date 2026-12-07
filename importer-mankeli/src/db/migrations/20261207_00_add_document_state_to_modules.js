const { STRING } = require('sequelize')

module.exports = {
  up: async queryInterface => {
    await queryInterface.addColumn('modules', 'document_state', STRING)
  },
  down: async queryInterface => {
    await queryInterface.removeColumn('modules', 'document_state')
  }
}
