const { Model, STRING, DATE, ARRAY, JSONB, Op } = require('sequelize')
const { sequelize } = require('../config/db')

class CourseUnit extends Model {}

CourseUnit.init(
  {
    id: {
      type: STRING,
      primaryKey: true
    },
    groupId: {
      type: STRING
    },
    code: {
      type: STRING
    },
    credits: {
      type: JSONB
    },
    name: {
      type: JSONB
    },
    validityPeriod: {
      type: JSONB
    },
    gradeScaleId: {
      type: STRING
    },
    studyLevel: {
      type: STRING
    },
    courseUnitType: {
      type: STRING
    },
    possibleAttainmentLanguages: {
      type: ARRAY(STRING)
    },
    assessmentItemOrder: {
      type: ARRAY(STRING)
    },
    organisations: {
      type: JSONB
    },
    universityOrgIds: {
      type: ARRAY(STRING)
    },
    studyFields: {
      type: ARRAY(STRING)
    },
    substitutions: {
      type: JSONB
    },
    completionMethods: {
      type: JSONB
    },
    responsibilityInfos: {
      type: JSONB
    },
    documentState: {
      type: STRING
    },
    createdAt: {
      type: DATE
    },
    updatedAt: {
      type: DATE
    }
  },
  {
    defaultScope: {
      where: {
        [Op.or]: [{ documentState: null }, { documentState: 'ACTIVE' }]
      }
    },
    indexes: [
      {
        fields: ['group_id']
      }
    ],
    underscored: true,
    sequelize,
    modelName: 'course_unit',
    tableName: 'course_units'
  }
)

module.exports = CourseUnit
