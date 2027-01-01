/**
 * Overseas deployments (`/api/deployments`). Every route answers 404 while DEPLOYMENT_CHANNELS_ENABLED is not 'true'.
 * Who may call what is decided by the `deployment:*` entries in the permission registry; the data rules are in
 * DeploymentService.
 */
const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const { authenticateToken } = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const { getLogger } = require('../middleware/requestContext');
const { writeAuditLog } = require('../utils/auditLog');
const { isDeploymentChannelsEnabled } = require('../config/deployments');
const deployments = require('../services/DeploymentService');
const joinRequests = require('../services/DeploymentRequestService');

const router = express.Router();

router.use((req, res, next) => {
  if (!isDeploymentChannelsEnabled()) return res.status(404).json({ error: 'Not found' });
  next();
});

const id = (name) => param(name).isInt({ min: 1 }).withMessage(`${name} must be a positive number`).toInt();
const teamId = (name) => body(name).isInt({ min: 1 }).withMessage('Choose an organisation').toInt();
const text = () =>
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 500 })
    .withMessage('The description can be at most 500 characters');

/** Validate, run, audit (after the change committed), and map service errors to their status. */
const handle = (work, { action, status = 200 } = {}) => async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg, errors: errors.array() });
  }
  try {
    const actor = await deployments.getActor(req.user);
    const result = (await work(req, actor)) || {};
    if (action) {
      await writeAuditLog({
        userId: req.user.userId,
        action,
        resourceType: 'deployment',
        resourceId: Number(req.params.deploymentId || result.id) || null,
        details: { ...req.params, ...req.body }
      });
    }
    res.status(status).json(result);
  } catch (error) {
    if (error.name === 'DeploymentError') {
      return res.status(error.status).json({ error: error.message, ...error.extra });
    }
    getLogger().error({ err: error }, 'Deployment request failed');
    res.status(500).json({ error: 'The deployment request failed' });
  }
};

router.get('/', authenticateToken, authorize, handle((req, actor) => deployments.overview(actor)));

router.get('/nav', authenticateToken, authorize, handle((req, actor) => deployments.navState(actor)));

router.get('/options', authenticateToken, authorize, handle((req, actor) => deployments.options(actor)));

router.get('/requests', authenticateToken, authorize,
  handle(async (req, actor) => ({ requests: await joinRequests.listDecidable(actor) })));

router.post('/requests/:requestId/approve', authenticateToken, authorize, [id('requestId')],
  handle((req, actor) => joinRequests.approve(actor, req.params.requestId), { action: 'deployment.request_approve' }));

router.post('/requests/:requestId/decline', authenticateToken, authorize, [id('requestId')],
  handle((req, actor) => joinRequests.decline(actor, req.params.requestId), { action: 'deployment.request_decline' }));

router.post('/:deploymentId/requests', authenticateToken, authorize, [
  id('deploymentId'),
  body('type').isIn(['member', 'organisation']).withMessage('Choose who is asking to join')
], handle((req, actor) => joinRequests.requestToJoin(actor, req.params.deploymentId, req.body.type),
  { action: 'deployment.request_join', status: 201 }));

router.delete('/:deploymentId/me', authenticateToken, authorize, [id('deploymentId')],
  handle((req, actor) => deployments.leave(actor, req.params.deploymentId), { action: 'deployment.leave' }));

router.delete('/:deploymentId/requests/:type', authenticateToken, authorize, [
  id('deploymentId'),
  param('type').isIn(['member', 'organisation']).withMessage('Choose which request to withdraw')
], handle((req, actor) => joinRequests.withdraw(actor, req.params.deploymentId, req.params.type),
  { action: 'deployment.request_withdraw' }));

router.post('/', authenticateToken, authorize, [
  body('countryCode').isString().isLength({ min: 3, max: 3 }).withMessage('Choose a country'),
  body('endsAt').optional({ nullable: true }).isString(),
  text(),
  body('ownerTeamId').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
  body('invite').optional().isArray({ max: 100 }),
  body('invite.*').isInt({ min: 1 }).withMessage('Choose an organisation').toInt()
], handle((req, actor) => deployments.create(actor, req.body), { action: 'deployment.create', status: 201 }));

router.post('/seed-standing', authenticateToken, authorize,
  handle((req, actor) => deployments.seedStanding(actor), { action: 'deployment.seed_standing' }));

router.get('/:deploymentId', authenticateToken, authorize, [id('deploymentId')],
  handle((req, actor) => deployments.detail(actor, req.params.deploymentId)));

router.get('/:deploymentId/candidates', authenticateToken, authorize, [
  id('deploymentId'),
  query('organisationId').isInt({ min: 1 }).withMessage('Choose an organisation').toInt()
], handle((req) => deployments.candidates(Number(req.query.organisationId))));

router.patch('/:deploymentId', authenticateToken, authorize, [
  id('deploymentId'),
  text(),
  body('ownerTeamId').optional({ nullable: true }).isInt({ min: 1 }).toInt()
], handle((req, actor) => deployments.update(actor, req.params.deploymentId, req.body), { action: 'deployment.update' }));

router.post('/:deploymentId/end', authenticateToken, authorize, [id('deploymentId')],
  handle((req, actor) => deployments.end(actor, req.params.deploymentId), { action: 'deployment.end' }));

router.post('/:deploymentId/organisations', authenticateToken, authorize, [id('deploymentId'), teamId('teamId')],
  handle((req, actor) => deployments.invite(actor, req.params.deploymentId, req.body.teamId),
    { action: 'deployment.invite_organisation' }));

router.patch('/:deploymentId/organisations/:teamId', authenticateToken, authorize, [
  id('deploymentId'),
  id('teamId'),
  body('endsAt').isString().withMessage('Choose an end date')
], handle((req, actor) => deployments.setEndDate(actor, req.params.deploymentId, req.params.teamId, req.body.endsAt),
  { action: 'deployment.set_end_date' }));

router.delete('/:deploymentId/organisations/:teamId', authenticateToken, authorize, [id('deploymentId'), id('teamId')],
  handle((req, actor) => deployments.removeOrganisation(actor, req.params.deploymentId, req.params.teamId),
    { action: 'deployment.remove_organisation' }));

router.post('/:deploymentId/additions', authenticateToken, authorize, [
  id('deploymentId'),
  teamId('organisationId'),
  body('userId').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
  body('teamId').optional({ nullable: true }).isInt({ min: 1 }).toInt()
], handle((req, actor) => deployments.addAddition(actor, req.params.deploymentId, req.body),
  { action: 'deployment.add_people', status: 201 }));

router.delete('/:deploymentId/additions/:additionId', authenticateToken, authorize, [id('deploymentId'), id('additionId')],
  handle((req, actor) => deployments.removeAddition(actor, req.params.deploymentId, req.params.additionId),
    { action: 'deployment.remove_people' }));

module.exports = router;
