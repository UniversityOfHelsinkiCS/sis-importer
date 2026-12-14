const router = require('express').Router()
const axios = require('axios').default
const { Op, QueryTypes } = require('sequelize')
const models = require('../models')
const { sequelize } = require('../config/db')
const fs = require('fs')
const https = require('https')
const _ = require('lodash')
const { sub } = require('date-fns/sub')
const { isBefore } = require('date-fns/isBefore')

const logger = require('../utils/logger')

const { SIS_API_URL, PROXY_TOKEN, KEY_PATH, CERT_PATH, API_KEY } = process.env

const hasCerts = KEY_PATH && CERT_PATH

const getHeaders = () => {
  if (!hasCerts) return { token: PROXY_TOKEN || '' }
  else if (hasCerts && API_KEY) return { 'X-Api-Key': API_KEY }
  return {}
}

const agent = hasCerts
  ? new https.Agent({
      cert: fs.readFileSync(CERT_PATH, 'utf8'),
      key: fs.readFileSync(KEY_PATH, 'utf8')
    })
  : new https.Agent()

const sisApi = axios.create({
  baseURL: SIS_API_URL,
  headers: getHeaders(),
  httpsAgent: agent
})

/**
 * Send assessments to Sisu
 */
router.post('/', async (req, res) => {
  const { body } = req
  logger.info(`Sending to Sisu: ${JSON.stringify(body)}`)
  try {
    const { data } = await sisApi.post('/hy-custom/assessments/send/kurki', body)
    return res.status(200).json(data)
  } catch (e) {
    if (e.response) {
      const { response } = e
      logger.info(`Sending entries to Sisu failed: ${JSON.stringify(response.data)}`)
      return res.status(response.status).json(response.data)
    }
    throw new Error(`Sending entries to Sisu failed: ${e.toString()}`)
  }
})

/**
 * Send erilliskirjaus to Sisu
 */
router.post('/send/course-unit-attainment', async (req, res) => {
  const { body } = req
  logger.info(`Sending to Sisu: ${JSON.stringify(body)}`)
  try {
    const { data } = await sisApi.post('/hy-custom/assessments/send/courseUnitAttainment', body)
    return res.status(200).json(data)
  } catch (e) {
    if (e.response) {
      const { response } = e
      logger.info(`Sending course unit attainments to Sisu failed: ${JSON.stringify(response.data)}`)
      return res.status(response.status).json(response.data)
    }
    throw new Error(`Sending course unit attainments to Sisu failed: ${e.toString()}`)
  }
})

/**
 * Post list of {courseCode, studentNumber} pairs here to get their attainments.
 *
 * Use req param noSubstitutions=true to include attainments for the course code only.
 *
 * Use req param includeOtherCourseUnits=true to also get attainments of the code's own assessment
 * items that are recorded under another course unit including them.
 */
router.post('/attainments', async (req, res) => {
  const data = req.body
  const { noSubstitutions } = req.query
  const includeOtherCourseUnits = req.query.includeOtherCourseUnits === 'true'

  if (!Array.isArray(data)) return res.status(400).send({ error: 'Input should be an array' })

  const persons = await models.Person.findAll({
    where: {
      studentNumber: { [Op.in]: data.map(({ studentNumber }) => studentNumber) }
    },
    raw: true
  })
  const gradeScales = await models.GradeScale.findAll({ raw: true })
  const allCourseUnits = await getAllCourseUnits(
    data.map(({ courseCode }) => courseCode),
    !!noSubstitutions
  )
  const assessmentItemIdsByCode = includeOtherCourseUnits
    ? await getAssessmentItemIdsByCode(data.map(({ courseCode }) => courseCode))
    : {}

  const output = []
  for (const { studentNumber, courseCode } of data) {
    const person = persons.find(p => p.studentNumber === studentNumber)
    if (!person || !allCourseUnits[courseCode]) {
      output.push({ studentNumber, courseCode, attainments: [] })
      continue
    }
    const onCourseUnit = { courseUnitId: { [Op.in]: allCourseUnits[courseCode].map(({ id }) => id) } }
    const assessmentItemIds = assessmentItemIdsByCode[courseCode] || []
    const allAttainments = await models.Attainment.findAll({
      where: {
        ...(assessmentItemIds.length
          ? { [Op.or]: [onCourseUnit, { assessmentItemId: { [Op.in]: assessmentItemIds } }] }
          : onCourseUnit),
        personId: person.id,
        misregistration: false,
        attainmentDate: { [Op.gt]: sub(new Date(), { years: 10 }) } // Why 10 years?
      },
      raw: true
    })
    const attainmentsWithGrade = allAttainments.map(attainment => ({
      ...attainment,
      grade: findGrade(gradeScales, attainment.gradeScaleId, attainment.gradeId)
    }))

    output.push({
      studentNumber,
      courseCode,
      attainments: attainmentsWithGrade
    })
  }
  return res.send(output)
})

/**
 * Get all attainments by course code and student number, including attainments
 * from substitutions for given course.
 *
 * Use req param noSubstitutions=true to include attainments for the course code only.
 */
router.get('/attainments/:courseCode/:studentNumber', async (req, res) => {
  const { courseCode: code, studentNumber } = req.params
  const { noSubstitutions } = req.query

  if (!code || !studentNumber) return res.status(400).send('Missing course code or student number')

  const { id: personId } = await models.Person.findOne({
    where: {
      studentNumber
    },
    attributes: ['id'],
    raw: true
  })

  if (!personId) return res.status(400).send(`No person found with student number ${studentNumber}`)

  const allCourseUnits = await getCourseUnits(code, !!noSubstitutions)

  const allAttainments = await models.Attainment.findAll({
    where: {
      courseUnitId: {
        [Op.in]: allCourseUnits.map(({ id }) => id)
      },
      misregistration: false,
      attainmentDate: { [Op.gt]: sub(new Date(), { years: 10 }) },
      personId
    },
    raw: true
  })

  const gradeScales = await models.GradeScale.findAll({ raw: true })

  const data = allAttainments.map(attainment => ({
    ...attainment,
    grade: findGrade(gradeScales, attainment.gradeScaleId, attainment.gradeId)
  }))

  return res.send(data)
})

/**
 * Post array of {personId, id (hy-kur-*), gradeId} attainments. This endpoint
 * will return the data with additional field called registered with attainment type or false.
 *
 * Performance of this is still WIP...
 */
router.post('/verify', async (req, res) => {
  const data = req.body
  if (!Array.isArray(data)) return res.status(400).send({ error: 'Input should be an array' })

  const attainments = await models.Attainment.findAll({
    where: {
      personId: { [Op.in]: data.map(({ personId }) => personId) },
      attainmentDate: { [Op.gt]: sub(new Date(), { years: 10 }) },
      misregistration: false
    },
    raw: true
  })

  const output = data.map(entry => {
    const courseUnitAttainment = attainments.find(attainment => {
      if (attainment.id === entry.id && attainment.type === 'CourseUnitAttainment') return true
      return (
        attainment.personId === entry.personId && attainment.type === 'CourseUnitAttainment',
        Array.isArray(attainment.assessmentItemAttainmentIds) &&
          attainment.assessmentItemAttainmentIds.includes(entry.id)
      )
    })

    if (courseUnitAttainment) return { ...entry, registered: courseUnitAttainment.type }

    const assessmentItemAttainment = attainments.find(attainment => attainment.id === entry.id)
    return { ...entry, registered: assessmentItemAttainment ? assessmentItemAttainment.type : false }
  })
  return res.send(output)
})

const ATTAINMENT_STATUS_LIMIT = 1000

/**
 * Post an array of attainment ids, the hy-kur-* Suotar sent to Sisu. Returns the attainment
 * Sisu holds for each, or null.
 *
 * Not /verify, which cannot answer courses.mooc.fi: it filters misregistered attainments away,
 * so a reversal is indistinguishable from nothing, and it never returns the match's own id.
 */
router.post('/attainment-status', async (req, res) => {
  const ids = req.body
  if (!Array.isArray(ids)) return res.status(400).send({ error: 'Input should be an array' })
  if (ids.length > ATTAINMENT_STATUS_LIMIT)
    return res.status(400).send({ error: `At most ${ATTAINMENT_STATUS_LIMIT} ids per request` })
  if (!ids.every(id => typeof id === 'string')) return res.status(400).send({ error: 'Ids should be strings' })

  const attributes = ['id', 'personId', 'type', 'misregistration', 'assessmentItemAttainmentIds']

  const submittedAttainments = await models.Attainment.findAll({
    where: { id: { [Op.in]: ids } },
    attributes,
    raw: true
  })

  // assessmentItemAttainmentIds carries no index, so the person is what makes this affordable.
  const personIds = _.uniq(submittedAttainments.map(a => a.personId))
  const courseUnitAttainments = personIds.length
    ? await models.Attainment.findAll({
        where: {
          personId: { [Op.in]: personIds },
          type: 'CourseUnitAttainment',
          assessmentItemAttainmentIds: { [Op.overlap]: ids }
        },
        attributes,
        raw: true
      })
    : []

  const output = ids.map(submittedId => {
    const submittedAttainment = submittedAttainments.find(a => a.id === submittedId)
    if (!submittedAttainment) return { id: submittedId, attainment: null }

    // What Sisu built from the submitted attainment, which is the final registration.
    const finalAttainments = courseUnitAttainments.filter(
      a => a.personId === submittedAttainment.personId && a.assessmentItemAttainmentIds.includes(submittedId)
    )
    // Misregistered attainments stay in the data, so prefer a valid final attainment over a
    // reversed one where both exist.
    const reported = finalAttainments.find(a => !a.misregistration) || finalAttainments[0] || submittedAttainment

    return {
      id: submittedId,
      attainment: { id: reported.id, type: reported.type, misregistration: !!reported.misregistration }
    }
  })
  return res.send(output)
})

const hasDocumentState = (enrolment, state) => enrolment.assessmentItem.documentState === state

/**
 * Assessment items are stored as snapshots, one row per (id, modificationOrdinal), and are
 * joined to enrolments by the non-unique id. Ranks the resulting rows so that the snapshot
 * live in Sisu comes first: active before deleted, newest modification first.
 */
const newestAssessmentItemSnapshotFirst = (a, b) => {
  const activeDiff = Number(hasDocumentState(b, 'ACTIVE')) - Number(hasDocumentState(a, 'ACTIVE'))
  if (activeDiff !== 0) return activeDiff

  const deletedDiff = Number(hasDocumentState(a, 'DELETED')) - Number(hasDocumentState(b, 'DELETED'))
  if (deletedDiff !== 0) return deletedDiff

  const enrolmentDiff = (Number(b.modificationOrdinal) || 0) - (Number(a.modificationOrdinal) || 0)
  if (enrolmentDiff !== 0) return enrolmentDiff

  return (Number(b.assessmentItem.modificationOrdinal) || 0) - (Number(a.assessmentItem.modificationOrdinal) || 0)
}

/**
 * Get all enrolments for given person and course code. All enrolments are enriched with
 * course unit realisation data of the enrolment. Only the newest snapshot of each
 * (enrolment, assessment item) pair is returned.
 * Post list of {personId, code} objects.
 *
 * Use req param includeOtherCourseUnits=true to also get enrolments made through another course
 * unit on one of the code's own assessment items. They come back under the code asked for;
 * courseUnit.code tells which course unit the enrolment was made through.
 */
router.post('/enrolments', async (req, res) => {
  const data = req.body
  const includeOtherCourseUnits = req.query.includeOtherCourseUnits === 'true'
  if (!Array.isArray(data)) return res.status(400).send({ error: 'Input should be an array' })

  if (data.some(row => !row.personId || !row.code))
    throw new Error('Input should be a list of { personId, code } objects')

  const groupIdsByCode = includeOtherCourseUnits ? await getGroupIdsByCode(data.map(({ code }) => code)) : {}
  const ownGroupIds = code => groupIdsByCode[code] || []

  // A $nested.column$ reference is not mapped from the attribute name, hence the snake case
  const onCourse = code =>
    ownGroupIds(code).length
      ? {
          [Op.or]: [
            { '$courseUnit.code$': code },
            { '$assessmentItem.primary_course_unit_group_id$': { [Op.in]: ownGroupIds(code) } }
          ]
        }
      : { '$courseUnit.code$': code }

  const enrolments = await models.Enrolment.findAll({
    where: {
      [Op.or]: data.map(({ personId, code }) => ({
        [Op.and]: [{ personId }, onCourse(code), { state: 'ENROLLED' }]
      }))
    },
    include: [
      {
        model: models.AssessmentItem,
        as: 'assessmentItem',
        attributes: ['credits', 'gradeScaleId', 'modificationOrdinal', 'documentState', 'primaryCourseUnitGroupId']
      },
      {
        model: models.CourseUnitRealisation,
        as: 'courseUnitRealisation',
        attributes: ['activityPeriod', 'name']
      },
      { model: models.CourseUnit, as: 'courseUnit', attributes: ['credits', 'gradeScaleId', 'code'] }
    ],
    raw: true,
    nest: true
  })
  const newestSnapshots = Object.values(_.groupBy(enrolments, e => `${e.id}_${e.assessmentItemId}`))
    .map(snapshots => snapshots.sort(newestAssessmentItemSnapshotFirst)[0])
    .sort(newestAssessmentItemSnapshotFirst)

  const isFor =
    ({ personId, code }) =>
    e =>
      e.personId === personId &&
      (e.courseUnit.code === code || ownGroupIds(code).includes(e.assessmentItem.primaryCourseUnitGroupId))

  // One row per pair asked about, empty when the person has no enrolment on the course
  return res.send(
    _.uniqBy(data, ({ personId, code }) => `${personId} ${code}`).map(({ personId, code }) => ({
      personId,
      code,
      enrolments: newestSnapshots.filter(isFor({ personId, code }))
    }))
  )
})

router.post('/acceptors', async (req, res) => {
  const data = req.body
  if (!Array.isArray(data)) return res.status(400).send({ error: 'Input should be an array' })
  const realisations = await models.CourseUnitRealisation.findAll({
    where: { id: { [Op.in]: data } },
    raw: true
  })
  if (!realisations.length) return res.status(404).send('Realisation not found')

  const acceptors = realisations.reduce((acc, { id, responsibilityInfos }) => {
    acc[id] = responsibilityInfos
      .filter(
        ({ roleUrn }) =>
          roleUrn === 'urn:code:course-unit-realisation-responsibility-info-type:teacher' ||
          roleUrn === 'urn:code:course-unit-realisation-responsibility-info-type:responsible-teacher'
      )
      .map(({ personId, text }) => ({
        roleUrn: 'urn:code:attainment-acceptor-type:approved-by',
        personId,
        text
      }))
    return acc
  }, {})
  return res.send(acceptors)
})

router.post('/resolve_user', async (req, res) => {
  const { email, employeeId, uid } = req.body
  const filters = {}
  if (email) filters.primaryEmail = email
  if (employeeId) filters.employeeNumber = employeeId
  if (uid) filters.eduPersonPrincipalName = `${uid}@helsinki.fi`
  const user = await models.Person.findOne({ where: filters, raw: true })
  if (!user) return res.send({})
  const courseUnitRealisations = await models.CourseUnitRealisation.findAll({
    attributes: ['assessmentItemIds'],
    where: {
      responsibilityInfos: {
        [Op.contains]: [{ personId: user.id }]
      },
      courseUnitRealisationTypeUrn: { [Op.iLike]: 'urn:code:course-unit-realisation-type:teaching-participation-%' }
    },
    raw: true
  })

  const assessmentItemIds = _.uniq(courseUnitRealisations.map(cur => cur.assessmentItemIds).flat())

  const assessmentItems = await models.AssessmentItem.findAll({
    where: {
      id: { [Op.in]: assessmentItemIds }
    },
    include: [
      {
        model: models.CourseUnit,
        as: 'courseUnit'
      }
    ],
    raw: true
  })
  const codes = _.uniq(assessmentItems.map(a => a['courseUnit.code']))

  return res.send({ ...user, courses: codes })
})

const PERSON_SEARCH_MIN_LENGTH = 3
const PERSON_SEARCH_MAX_LENGTH = 100
const PERSON_SEARCH_LIMIT = 20

// Å, ä and ö read as a and o, so a name can be typed without them
const folded = sql => `translate(lower(${sql}), 'åäöéü', 'aaoeu')`

const likeEscaped = text => text.replace(/[\\%_]/g, char => `\\${char}`)

/**
 * Employees with a username whose names, username or email contain every word of the search,
 * or whose employee number is the search. Those with a word starting a name come first.
 */
router.get('/persons', async (req, res) => {
  const { search } = req.query
  const trimmed = typeof search === 'string' ? search.trim() : ''
  if (trimmed.length < PERSON_SEARCH_MIN_LENGTH || trimmed.length > PERSON_SEARCH_MAX_LENGTH) {
    return res
      .status(400)
      .send({ error: `Search with ${PERSON_SEARCH_MIN_LENGTH} to ${PERSON_SEARCH_MAX_LENGTH} characters` })
  }

  const words = trimmed.split(/\s+/).map(likeEscaped)
  const replacements = { search: trimmed, limit: PERSON_SEARCH_LIMIT }
  words.forEach((word, i) => {
    replacements[`contains${i}`] = `%${word}%`
    replacements[`starts${i}`] = `% ${word}%`
  })
  const containsAll = words.map((_word, i) => `searchable LIKE ${folded(`:contains${i}`)}`).join(' AND ')
  const notStarting = words
    .map((_word, i) => `CASE WHEN ' ' || searchable LIKE ${folded(`:starts${i}`)} THEN 0 ELSE 1 END`)
    .join(' + ')

  const persons = await sequelize.query(
    `SELECT id, first_names AS "firstNames", last_name AS "lastName", call_name AS "callName",
      edu_person_principal_name AS "eduPersonPrincipalName", employee_number AS "employeeNumber",
      primary_email AS "primaryEmail"
    FROM (
      SELECT *, ${folded("concat_ws(' ', first_names, last_name, call_name, edu_person_principal_name, primary_email)")} AS searchable
      FROM persons
      WHERE employee_number IS NOT NULL AND edu_person_principal_name IS NOT NULL AND dead IS NOT TRUE
    ) employees
    WHERE employee_number = :search OR (${containsAll})
    ORDER BY ${notStarting}, last_name, first_names
    LIMIT :limit`,
    { replacements, type: QueryTypes.SELECT }
  )

  return res.send(persons)
})

router.get('/responsibles/:courseCode', async (req, res) => {
  const { courseCode: code } = req.params
  if (!code) return res.status(400).send('Missing course code')

  const courseUnits = await models.CourseUnit.findAll({ where: { code }, attributes: ['groupId'] })
  const groupIds = _.uniq(courseUnits.map(({ groupId }) => groupId))
  const assessmentItems = await models.AssessmentItem.findAll({
    where: {
      primaryCourseUnitGroupId: { [Op.in]: groupIds }
    },
    attributes: ['id']
  })
  const courseUnitRealisations = await models.CourseUnitRealisation.scope([
    { method: ['assessmentItemIdsOverlap', assessmentItems.map(({ id }) => id)] }
  ]).findAll({ raw: true, attributes: ['responsibilityInfos'] })

  const persons = await models.Person.findAll({
    where: {
      id: {
        [Op.in]: _.uniq(
          courseUnitRealisations.map(({ responsibilityInfos }) => responsibilityInfos.map(r => r.personId)).flat()
        )
      }
    }
  })
  const personsById = persons.reduce((acc, p) => {
    acc[p.id] = p
    return acc
  }, {})

  const personsWithRoles = courseUnitRealisations.reduce((acc, r) => {
    for (const role of r.responsibilityInfos) {
      if (!acc[role.personId]) {
        acc[role.personId] = { person: personsById[role.personId], roles: [role.roleUrn] }
        continue
      }
      acc[role.personId].roles.push(role.roleUrn)
      acc[role.personId].roles = _.uniq(acc[role.personId].roles)
    }
    return acc
  }, {})

  return res.send(personsWithRoles)
})

const DAY = 24 * 60 * 60 * 1000

/**
 * Extensions made after the previous validity had already ended. A lapsed study right looks
 * unbroken in its newest validity, so only the version history shows the gap: from the old end
 * date until the extending version appeared. A gap counts only if the importer stored the old end
 * date before it passed, which rules out versions imported after the fact, and only if it lasted
 * a day, which absorbs import lag around the end date.
 */
const findLapses = versions => {
  const byOrdinal = _.sortBy(versions, v => Number(v.modificationOrdinal) || 0)
  const lapses = []
  for (let i = 1; i < byOrdinal.length; i++) {
    const endedOn = byOrdinal[i - 1].valid && byOrdinal[i - 1].valid.endDate
    const after = byOrdinal[i]
    const newEnd = after.valid && after.valid.endDate
    if (!endedOn || !after.createdAt || (newEnd && newEnd <= endedOn)) continue

    const endFirstSeen = Math.min(
      ...byOrdinal
        .slice(0, i)
        .filter(v => v.valid && v.valid.endDate === endedOn)
        .map(v => new Date(v.createdAt).getTime())
    )
    const ended = new Date(endedOn).getTime()
    if (endFirstSeen < ended && new Date(after.createdAt).getTime() - ended >= DAY) {
      lapses.push({ endedOn, extendedAt: after.createdAt })
    }
  }
  return lapses
}

/**
 * Newest snapshot of each study right, leaving out those with snapshots only in the future,
 * with the lapses its version history reveals.
 */
const newestSnapshots = studyRights =>
  Object.values(_.groupBy(studyRights, 'id'))
    .map(versions => {
      // A joined include can repeat a version, so versions are told apart by ordinal
      const current = _.uniqBy(
        versions
          .filter(r => isBefore(new Date(r.snapshotDateTime), new Date()))
          .sort((a, b) => {
            const snapshotDiff = new Date(b.snapshotDateTime) - new Date(a.snapshotDateTime)
            if (snapshotDiff !== 0) return snapshotDiff
            return (Number(b.modificationOrdinal) || 0) - (Number(a.modificationOrdinal) || 0)
          }),
        'modificationOrdinal'
      )
      if (!current.length) return null
      const { createdAt, ...newest } = current[0]
      return { ...newest, lapses: findLapses(current) }
    })
    .filter(s => !!s)

router.post('/study-rights', async (req, res) => {
  const data = req.body
  if (!Array.isArray(data)) return res.status(400).send({ error: 'Input should be an array' })
  const studyRights = await models.StudyRight.findAll({
    where: {
      id: data,
      documentState: 'ACTIVE'
    },
    attributes: ['id', 'personId', 'valid', 'snapshotDateTime', 'grantDate', 'modificationOrdinal', 'createdAt'],
    include: [{ model: models.TermRegistrations }],
    nest: true,
    raw: true
  })
  return res.send(newestSnapshots(studyRights))
})

router.post('/study-rights-by-person', async (req, res) => {
  const data = req.body
  if (!Array.isArray(data)) return res.status(400).send({ error: 'Input should be an array' })
  const studyRights = await models.StudyRight.findAll({
    where: { personId: data, documentState: 'ACTIVE' },
    attributes: ['id', 'personId', 'valid', 'snapshotDateTime', 'grantDate', 'modificationOrdinal', 'createdAt'],
    include: [{ model: models.Organisation, attributes: ['code'] }, { model: models.TermRegistrations }],
    nest: true,
    raw: true
  })

  return res.send(newestSnapshots(studyRights))
})

router.get('/study-right/:id', async (req, res) => {
  const { id } = req.params
  if (!id) return res.status(400).send('Missing course code')

  const studyRights = await models.StudyRight.findAll({
    where: {
      id,
      documentState: 'ACTIVE'
    },
    attributes: ['id', 'personId', 'valid', 'snapshotDateTime', 'grantDate', 'modificationOrdinal'],
    raw: true
  })

  const out = studyRights.filter(r => r.snapshotDateTime)
  if (!out.length) return res.send(studyRights[0])
  const sorted = out
    .filter(r => isBefore(new Date(r.snapshotDateTime), new Date()))
    .sort((a, b) => {
      const snapshotDiff = new Date(b.snapshotDateTime) - new Date(a.snapshotDateTime)
      if (snapshotDiff !== 0) return snapshotDiff
      return (Number(b.modificationOrdinal) || 0) - (Number(a.modificationOrdinal) || 0)
    })

  return res.send(sorted[0] || {})
})

router.get('/:code/course-units', async (req, res) => {
  const { code } = req.params
  return res.send(
    await models.CourseUnit.findAll({
      where: {
        code
      },
      attributes: ['id', 'name', 'validityPeriod'],
      raw: true
    })
  )
})

/**
 * @deprecated Use POST /course-units, which returns the same and more. Kept until the Suotar
 * releases still calling this are gone.
 */
router.post('/course-unit-ids', async (req, res) => {
  const code = req.body
  if (!Array.isArray(code)) return res.status(400).send({ error: 'Input should be an array' })
  const units = await models.CourseUnit.findAll({
    where: {
      code
    },
    attributes: ['id', 'name', 'validityPeriod', 'code'],
    raw: true
  })
  return res.send(_.groupBy(units, 'code'))
})

// The newest version of these organisations and of every one above them, by id
const organisationsWithParents = async ids => {
  const byId = {}
  const asked = new Set()
  let next = _.uniq(ids)
  while (next.length) {
    next.forEach(id => asked.add(id))
    const versions = await models.Organisation.findAll({
      where: { id: next },
      attributes: ['id', 'parentId', 'code', 'modificationOrdinal'],
      raw: true
    })
    for (const [id, own] of Object.entries(_.groupBy(versions, 'id'))) {
      byId[id] = _.maxBy(own, ({ modificationOrdinal }) => Number(modificationOrdinal))
    }
    next = _.uniq(Object.values(byId).map(({ parentId }) => parentId)).filter(id => id && !asked.has(id))
  }
  return byId
}

// Codes of the organisation and its parents, up to the root; stops on a missing parent or a cycle
const codesToRoot = (organisationsById, id) => {
  const codes = []
  const seen = new Set()
  for (let org = organisationsById[id]; org && !seen.has(org.id); org = organisationsById[org.parentId]) {
    seen.add(org.id)
    if (org.code) codes.push(org.code)
  }
  return codes
}

// Every version of the course units with these codes, with what Suotar needs to create a course
// for one and to register attainments on it. organisationCodes has the course unit's organisations
// and all above them: a study right is granted by a faculty, which they can sit under.
router.post('/course-units', async (req, res) => {
  const codes = req.body
  if (!Array.isArray(codes)) return res.status(400).send({ error: 'Input should be an array' })
  const units = await models.CourseUnit.findAll({
    where: { code: codes },
    attributes: [
      'id',
      'code',
      'name',
      'validityPeriod',
      'credits',
      'gradeScaleId',
      'possibleAttainmentLanguages',
      'organisations'
    ],
    raw: true
  })
  const organisationIdsOf = ({ organisations }) => (organisations || []).map(({ organisationId }) => organisationId)
  const organisationsById = await organisationsWithParents(units.flatMap(organisationIdsOf))
  const withOrganisationCodes = ({ organisations, ...unit }) => ({
    ...unit,
    organisationCodes: _.uniq(organisationIdsOf({ organisations }).flatMap(id => codesToRoot(organisationsById, id)))
  })
  return res.send(_.groupBy(units.map(withOrganisationCodes), 'code'))
})

router.get('/course-unit-enrolments/:code/', async (req, res) => {
  const { code } = req.params
  const courseUnits = await models.CourseUnit.findAll({ where: { code }, attributes: ['groupId'] })
  const groupIds = _.uniq(courseUnits.map(({ groupId }) => groupId))
  const assessmentItems = await models.AssessmentItem.findAll({
    where: { primaryCourseUnitGroupId: groupIds },
    attributes: ['id', 'gradeScaleId'],
    raw: true
  })
  const courseUnitRealisations = await models.CourseUnitRealisation.scope([
    { method: ['assessmentItemIdsOverlap', assessmentItems.map(({ id }) => id)] }
  ]).findAll({ raw: true, attributes: ['name', 'id', 'activityPeriod', 'assessmentItemIds'] })
  const enrollments = await models.Enrolment.findAll({
    where: {
      courseUnitRealisationId: courseUnitRealisations.map(({ id }) => id),
      state: 'ENROLLED'
    },
    include: [
      {
        model: models.Person,
        attributes: ['studentNumber', 'firstNames', 'lastName', 'primaryEmail', 'secondaryEmail']
      }
    ],
    raw: true,
    nest: true
  })
  const grouped = _.groupBy(enrollments, 'courseUnitRealisationId')
  return res.send(
    Object.keys(grouped).map(key => {
      const { name, activityPeriod, assessmentItemIds, id } = courseUnitRealisations.find(r => r.id === key)
      const { gradeScaleId } = assessmentItems.find(a => assessmentItemIds.includes(a.id))
      return {
        enrollments: grouped[key],
        name,
        id,
        activityPeriod,
        gradeScaleId
      }
    })
  )
})

// Currently not used
router.post('/substitutions', async (req, res) => {
  const codes = req.body
  if (!Array.isArray(codes)) return res.status(400).send({ error: 'Input should be an array' })
  const courseUnits = await getAllCourseUnits(codes)
  return res.send(
    codes.reduce((acc, code) => {
      acc[code] = [...new Set(courseUnits[code].map(c => c.code))]
      return acc
    }, {})
  )
})

const findGrade = (gradeScales, gradeScaleId, gradeId) =>
  gradeScales.find(({ id }) => id === gradeScaleId).grades.find(({ localId }) => localId === String(gradeId))

/**
 * Get course units and substitutions by course code
 */
const getCourseUnits = async (code, noSubstitutions = false) => {
  const courseUnits = await models.CourseUnit.findAll({
    where: { code },
    attributes: ['groupId', 'substitutions'],
    raw: true
  })
  if (!courseUnits.length) return []

  if (noSubstitutions) return courseUnits

  const groupIds = [
    ...new Set(
      courseUnits
        .map(c => c.groupId)
        .concat(courseUnits.map(c => c.substitutions.map(sub => sub[0].courseUnitGroupId)))
        .flat()
    )
  ]
  return (
    (await models.CourseUnit.findAll({
      where: {
        groupId: {
          [Op.in]: groupIds
        }
      },
      raw: true
    })) || []
  )
}

/**
 * The group ids of the course units carrying each code. An assessment item names the group it
 * belongs to in primaryCourseUnitGroupId, whichever course units include it.
 * Output: {courseCode: [groupIds]}
 */
const getGroupIdsByCode = async codes => {
  const courseUnits = await models.CourseUnit.findAll({
    where: { code: { [Op.in]: _.uniq(codes) } },
    attributes: ['code', 'groupId'],
    raw: true
  })
  return _.mapValues(_.groupBy(courseUnits, 'code'), units => _.uniq(units.map(({ groupId }) => groupId)))
}

/**
 * The ids of the assessment items each code owns.
 * Output: {courseCode: [assessmentItemIds]}
 */
const getAssessmentItemIdsByCode = async codes => {
  const groupIdsByCode = await getGroupIdsByCode(codes)
  const assessmentItems = await models.AssessmentItem.findAll({
    where: { primaryCourseUnitGroupId: { [Op.in]: _.uniq(Object.values(groupIdsByCode).flat()) } },
    attributes: ['id', 'primaryCourseUnitGroupId'],
    raw: true
  })
  return _.mapValues(groupIdsByCode, groupIds =>
    _.uniq(assessmentItems.filter(a => groupIds.includes(a.primaryCourseUnitGroupId)).map(({ id }) => id))
  )
}

/**
 * Get course units and substitutions by course codes.
 * Output: {courseCode: [courseUnits]}
 */
const getAllCourseUnits = async (codes, noSubstitutions = false) => {
  const courseUnits = await models.CourseUnit.findAll({
    where: { code: { [Op.in]: codes } },
    attributes: ['groupId', 'substitutions', 'code', 'id'],
    raw: true
  })
  if (!courseUnits.length) return []
  if (noSubstitutions)
    return courseUnits.reduce((acc, cUnit) => {
      acc[cUnit.code] = courseUnits.filter(c => c.code === cUnit.code)
      return acc
    }, {})

  // All group ids, including substitutions
  const groupIds = [
    ...new Set(
      courseUnits
        .map(c => c.groupId)
        .concat(courseUnits.map(c => c.substitutions.map(sub => sub[0].courseUnitGroupId)))
        .flat()
    )
  ]

  // All course units
  const withSubs =
    (await models.CourseUnit.findAll({
      where: {
        groupId: {
          [Op.in]: groupIds
        }
      },
      raw: true
    })) || []

  // Group ids, including substitutions  by course code
  const gIdsByCode = withSubs.reduce((acc, cUnit) => {
    acc[cUnit.code] = [cUnit.groupId]
      .concat(courseUnits.map(c => c.substitutions.map(sub => sub[0].courseUnitGroupId)))
      .flat()
    return acc
  }, {})

  return withSubs.reduce((acc, cUnit, i, arr) => {
    acc[cUnit.code] = arr.filter(c => gIdsByCode[cUnit.code].includes(c.groupId))
    return acc
  }, {})
}

module.exports = router
