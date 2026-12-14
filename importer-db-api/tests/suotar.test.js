const { auth, invalidAuth } = require('./api')
const supertest = require('supertest')
const app = require('../src/app')
const models = require('../src/models')

test.skip('unauthorized users can not use endpoints', async () => {
  let resp = await supertest(app).get('/suotar/attainments/MAT11001/010408252')
  expect(resp.status).toBe(401)
  expect(resp.body).toStrictEqual({})

  resp = await supertest(app).get('/suotar/attainments/MAT11001/010408252').query(invalidAuth)
  expect(resp.status).toBe(401)
  expect(resp.body).toStrictEqual({})
})

test('gets attainments by student number and course code', async () => {
  const resp = await supertest(app).get('/suotar/attainments/MAT11001/433237').query(auth)
  expect(resp.status).toBe(200)
  expect(resp.body.length).toBe(1)

  const attainment = resp.body[0]
  expect(attainment.grade).not.toBeNull()
  expect(attainment.type).toBe('CourseUnitAttainment')
})

test('gets batch attainments by student number and course code', async () => {
  const studentNumbers = ['433237', '457144', 'not-a-student']
  const courseCode = 'MAT11001'
  const resp = await supertest(app)
    .post('/suotar/attainments')
    .query(auth)
    .send(studentNumbers.map(studentNumber => ({ courseCode, studentNumber })))
  expect(resp.status).toBe(200)
  expect(resp.body.length).toBe(3)

  const student1 = resp.body.find(a => a.studentNumber === studentNumbers[0])
  const student2 = resp.body.find(a => a.studentNumber === studentNumbers[1])
  const invalidStudent = resp.body.find(a => a.studentNumber === studentNumbers[2])

  expect(student1.attainments.length).toBe(1)
  expect(student2.attainments.length).toBe(1)
  expect(invalidStudent.attainments.length).toBe(0)

  expect(student1.attainments[0].personId).toBe('hy-hlo-136707223')
  expect(student1.attainments[0].credits).toBe(5)
  expect(student1.attainments[0].gradeId).toBe(4)
  expect(student2.attainments[0].personId).toBe('hy-hlo-136960999')
  expect(student2.attainments[0].credits).toBe(5)
  expect(student2.attainments[0].gradeId).toBe(5)
})

test('gets batch attainments with invalid data', async () => {
  const resp = await supertest(app).post('/suotar/attainments').query(auth).send('wat')
  expect(resp.status).toBe(400)
  expect(resp.body.error).not.toBeNull()
})

test('gets batch attainments by student number and course code with substituting course code', async () => {
  const resp = await supertest(app)
    .post('/suotar/attainments')
    .query(auth)
    .send([{ courseCode: '582204', studentNumber: '0012955237' }])
  expect(resp.status).toBe(200)
  expect(resp.body.length).toBe(1)

  expect(resp.body[0].attainments.length).toBe(1)
  expect(resp.body[0].attainments[0].personId).toBe('hy-hlo-78657540')
  expect(resp.body[0].attainments[0].courseUnitId).toBe('otm-009cfc3d-e43a-4eec-822e-e430b698d9dd') // Course code TKT20013
  expect(resp.body[0].attainments[0].credits).toBe(6)
  expect(resp.body[0].attainments[0].gradeId).toBe(4)
})

test('gets batch attainments by student number and course code without substitutions', async () => {
  const resp = await supertest(app)
    .post('/suotar/attainments')
    .query({ noSubstitutions: true })
    .query(auth)
    .send([{ courseCode: '582102', studentNumber: '495759' }])

  expect(resp.status).toBe(200)
  expect(resp.body.length).toBe(1)

  expect(resp.body[0].attainments.length).toBe(0)
})

test('keeps the course code attainments when other course units are included', async () => {
  const pairs = ['433237', '457144', 'not-a-student'].map(studentNumber => ({ courseCode: 'MAT11001', studentNumber }))
  const attainmentIds = body => body.map(({ attainments }) => attainments.map(({ id }) => id))

  const plain = await supertest(app)
    .post('/suotar/attainments')
    .query({ noSubstitutions: true })
    .query(auth)
    .send(pairs)
  const widened = await supertest(app)
    .post('/suotar/attainments')
    .query({ noSubstitutions: true, includeOtherCourseUnits: true })
    .query(auth)
    .send(pairs)

  expect(widened.status).toBe(200)
  expect(widened.body.map(({ studentNumber }) => studentNumber)).toEqual(pairs.map(p => p.studentNumber))
  attainmentIds(plain.body).forEach((ids, i) =>
    expect(attainmentIds(widened.body)[i]).toEqual(expect.arrayContaining(ids))
  )
})

test('gets batch enrollments by student number and course code', async () => {
  const personIds = ['hy-hlo-125835733', 'hy-hlo-124371492', 'not-a-student']
  const resp = await supertest(app)
    .post('/suotar/enrolments')
    .query(auth)
    .send(personIds.map(personId => ({ code: 'TKT20005', personId })))
  expect(resp.status).toBe(200)
  expect(resp.body.length).toBe(3)

  const student1 = resp.body.find(a => a.personId === personIds[0])
  const student2 = resp.body.find(a => a.personId === personIds[1])
  const invalidStudent = resp.body.find(a => a.personId === 'not-a-student')

  expect(student1.enrolments.length).toBe(2)
  for (const enrolment of student1.enrolments) {
    expect(enrolment.personId).toBe(personIds[0])
    expect(enrolment.courseUnitId).toBe('hy-CU-118024854-2020-08-01')
  }

  expect(student2.enrolments.length).toBe(3)
  student2.enrolments
    .toSorted((a, b) => new Date(a.enrolmentDateTime).getTime() - new Date(b.enrolmentDateTime).getTime())
    .forEach((enrolment, i) => {
      expect(enrolment.personId).toBe(personIds[1])
      if (i === 0) {
        expect(enrolment.courseUnitId).toBe('hy-CU-118024854-2020-08-01')
      } else {
        expect(enrolment.courseUnitId).toBe('hy-CU-118024854-2021-08-01')
      }
    })

  expect(invalidStudent.enrolments.length).toBe(0)
})

test('answers each pair once, under the code asked for', async () => {
  const pair = { code: 'TKT20005', personId: 'hy-hlo-125835733' }
  const resp = await supertest(app)
    .post('/suotar/enrolments')
    .query(auth)
    .send([pair, pair, { code: 'not-a-course', personId: pair.personId }])

  expect(resp.status).toBe(200)
  expect(resp.body.map(({ personId, code }) => [personId, code])).toEqual([
    [pair.personId, 'TKT20005'],
    [pair.personId, 'not-a-course']
  ])
  expect(resp.body[0].enrolments.length).toBe(2)
  expect(resp.body[1].enrolments.length).toBe(0)
})

test('keeps the course code enrolments when other course units are included', async () => {
  const pairs = ['hy-hlo-125835733', 'hy-hlo-124371492', 'not-a-student'].map(personId => ({
    code: 'TKT20005',
    personId
  }))
  const enrolmentIds = body => body.map(({ enrolments }) => enrolments.map(({ id }) => id))

  const plain = await supertest(app).post('/suotar/enrolments').query(auth).send(pairs)
  const widened = await supertest(app)
    .post('/suotar/enrolments')
    .query({ includeOtherCourseUnits: true })
    .query(auth)
    .send(pairs)

  expect(widened.status).toBe(200)
  expect(widened.body.map(({ personId, code }) => [personId, code])).toEqual(pairs.map(p => [p.personId, p.code]))
  enrolmentIds(plain.body).forEach((ids, i) =>
    expect(enrolmentIds(widened.body)[i]).toEqual(expect.arrayContaining(ids))
  )
  for (const { personId, enrolments } of widened.body) {
    for (const enrolment of enrolments) {
      expect(enrolment.personId).toBe(personId)
    }
  }
})

test.skip('gets batch enrollments with invalid data', async () => {
  let resp = await supertest(app).post('/suotar/enrolments').query(auth).send('wat')
  expect(resp.status).toBe(400)
  expect(resp.body.error).not.toBeNull()

  resp = await supertest(app)
    .post('/suotar/enrolments')
    .query(auth)
    .send([
      { code: null, personId: 'hy-hlo-130906952' },
      { code: 'TKT20005', personId: null }
    ])
  expect(resp.status).toBe(200)
  expect(resp.body).toEqual([])
})

test('gets acceptor persons for course unit realisation', async () => {
  const resp = await supertest(app).post('/suotar/acceptors').query(auth).send(['hy-CUR-125181002', 'not-a-course'])
  expect(resp.status).toBe(200)

  expect(resp.body['hy-CUR-125181002'].length).toBe(1)
  expect(resp.body['hy-CUR-125181002']).toEqual([
    {
      roleUrn: 'urn:code:attainment-acceptor-type:approved-by',
      personId: 'hy-hlo-1533943',
      text: null
    }
  ])
  expect(resp.body['not-a-course']).toBe(undefined)
})

test('gets responsible teachers correctly by course code', async () => {
  const resp = await supertest(app).get('/suotar/responsibles/MAT21019').query(auth)

  const persons = Object.keys(resp.body)

  expect(persons.length).toBe(6)
  for (const person of persons) {
    expect(resp.body[person].person).not.toBe(undefined)
    expect(resp.body[person].roles.length).toBeGreaterThan(0)
  }
})

test('gets every version of course units by code, with what a course needs', async () => {
  const resp = await supertest(app).post('/suotar/course-units').query(auth).send(['MAT21019', 'not-a-course'])
  expect(resp.status).toBe(200)
  expect(Object.keys(resp.body)).toEqual(['MAT21019'])

  for (const unit of resp.body.MAT21019) {
    expect(unit.code).toBe('MAT21019')
    for (const key of ['id', 'name', 'validityPeriod', 'credits', 'gradeScaleId', 'possibleAttainmentLanguages']) {
      expect(unit).toHaveProperty(key)
    }
  }
})

test('gives each course unit the codes of its organisations up to the faculty', async () => {
  const resp = await supertest(app).post('/suotar/course-units').query(auth).send(['MAT21019'])

  for (const unit of resp.body.MAT21019) {
    expect(unit.organisationCodes).toContain('H50')
  }
})

test('refuses course units for anything but a list of codes', async () => {
  const resp = await supertest(app).post('/suotar/course-units').query(auth).send({ code: 'MAT21019' })
  expect(resp.status).toBe(400)
})

describe('person search', () => {
  // The sample data has no employee with a username, so the test brings its own
  const person = {
    id: 'hy-hlo-suotar-person-search',
    firstNames: 'Saara Maria',
    lastName: 'Sijäinen',
    eduPersonPrincipalName: 'sasijain@helsinki.fi',
    employeeNumber: '9555555',
    primaryEmail: 'saara.sijainen@helsinki.fi'
  }
  const search = text =>
    supertest(app)
      .get('/suotar/persons')
      .query({ ...auth, search: text })

  beforeAll(() => models.Person.create(person))
  afterAll(() => models.Person.destroy({ where: { id: person.id } }))

  test('finds an employee by parts of their names, username or email, reading ä as a', async () => {
    for (const text of ['maria sijai', 'SASIJ', 'saara.sij', '9555555']) {
      const resp = await search(text)
      expect(resp.status).toBe(200)
      expect(resp.body.map(({ id }) => id)).toContain(person.id)
    }
  })

  test('refuses a search shorter than three characters', async () => {
    const resp = await search('ab')
    expect(resp.status).toBe(400)
  })
})
