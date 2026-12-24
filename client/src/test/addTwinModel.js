import { screen } from '@testing-library/react';

/** Choose a model in the Digital Twin test tabs' picker and press Add model. An empty `model` is the provider's default. */
export async function addTwinModel(user, model, providerId) {
  if (providerId) await user.selectOptions(await screen.findByRole('combobox', { name: 'AI provider' }), providerId);
  await user.selectOptions(await screen.findByRole('combobox', { name: 'Model' }), model);
  await user.click(screen.getByRole('button', { name: 'Add model' }));
}
