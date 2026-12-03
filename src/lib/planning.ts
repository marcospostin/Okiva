/** Home → Planejar: "Ver todas" das metas abre a página já na parte de metas. */
let goalsFocus = false

export const focusGoals = () => {
  goalsFocus = true
}

export const takeGoalsFocus = () => {
  const value = goalsFocus
  goalsFocus = false
  return value
}
